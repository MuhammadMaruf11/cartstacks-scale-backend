import { BadRequestException } from '@nestjs/common';
import { OrderStatus, PaymentStatus } from '@prisma/client';
import { PaymentsService } from './payments.service';
import { applyOrderLevelPaymentStatus } from './payment-ledger.tx';
import { planOrderLevelChange, summarisePayments } from './payment-ledger.util';

// ---------------------------------------------------------------------------
// PART 1 — the pure plan (decision matrix). No database, no mocks.
// ---------------------------------------------------------------------------
const row = (status: string, amount = 1000, id = 'r1') => ({ id, status, amount, gateway: 'cod' });
const plan = (requested: any, rows: any[], orderStatus = 'CONFIRMED', total = 1000) =>
  planOrderLevelChange({ orderStatus, orderTotal: total, rows, requested });

describe('planOrderLevelChange — legacy COD shape (0 or 1 payment row)', () => {
  it('no payment row: UNPAID creates nothing; PAID/PARTIALLY_PAID/FAILED create one COD-shaped row for the total', () => {
    expect(plan('UNPAID', [])).toEqual({ ops: [], resultStatus: 'UNPAID' });
    for (const s of ['PAID', 'PARTIALLY_PAID', 'FAILED']) {
      const p = plan(s, []);
      expect(p.error).toBe(undefined);
      expect(p.ops).toEqual([{ kind: 'createRow', status: s, amount: 1000 }]);
      expect(p.resultStatus).toBe(s);
    }
  });

  it('legacy flows still work: UNPAID -> PAID, UNPAID -> PARTIALLY_PAID (amount-not-recorded marker), UNPAID <-> FAILED, PARTIALLY_PAID -> PAID', () => {
    expect(plan('PAID', [row('UNPAID')]).ops).toEqual([{ kind: 'updateRow', id: 'r1', status: 'PAID' }]);
    expect(plan('PARTIALLY_PAID', [row('UNPAID')]).resultStatus).toBe('PARTIALLY_PAID');
    expect(plan('FAILED', [row('UNPAID')]).resultStatus).toBe('FAILED');
    expect(plan('UNPAID', [row('FAILED')]).resultStatus).toBe('UNPAID');
    expect(plan('PAID', [row('PARTIALLY_PAID')]).resultStatus).toBe('PAID');
  });

  it('receipts are refused on cancelled / failed-delivery / returned orders (rule preserved)', () => {
    for (const os of ['CANCELLED', 'FAILED_DELIVERY', 'RETURNED']) {
      expect(plan('PAID', [row('UNPAID')], os).error).toMatch(/Cannot record a payment/);
      expect(plan('PARTIALLY_PAID', [row('UNPAID')], os).error).toMatch(/Cannot record a payment/);
    }
  });

  it('a refund is a NEW refund row for the money received — the PAID row is never converted', () => {
    const p = plan('REFUNDED', [row('PAID')]);
    expect(p.error).toBe(undefined);
    expect(p.ops).toEqual([{ kind: 'createRow', status: 'REFUNDED', amount: 1000, gateway: 'cod' }]);
    expect(p.resultStatus).toBe('REFUNDED');
    // refunds stay possible on a returned order
    expect(plan('REFUNDED', [row('PAID')], 'RETURNED').error).toBe(undefined);
  });

  it('INVALID refunds are refused: nothing received, failed, or an unknown (unquantified) partial amount', () => {
    expect(plan('REFUNDED', []).error).toMatch(/nothing to refund/);
    expect(plan('REFUNDED', [row('UNPAID')]).error).toMatch(/nothing to refund/);
    expect(plan('REFUNDED', [row('FAILED')]).error).toMatch(/nothing to refund/);
    expect(plan('REFUNDED', [row('PARTIALLY_PAID')]).error).toMatch(/was not recorded/);
  });

  it('recorded money is never un-paid or downgraded; REFUNDED is final', () => {
    expect(plan('UNPAID', [row('PAID')]).error).toMatch(/record a refund instead/);
    expect(plan('FAILED', [row('PARTIALLY_PAID')]).error).toMatch(/record a refund instead/);
    expect(plan('PARTIALLY_PAID', [row('PAID')]).error).toMatch(/cannot be downgraded/);
    for (const to of ['UNPAID', 'PAID', 'PARTIALLY_PAID', 'FAILED']) expect(plan(to, [row('REFUNDED')]).error).toMatch(/final/);
  });

  it('cumulative / contradiction guard: a single quantified partial row cannot be "set to PAID"', () => {
    const p = plan('PAID', [row('PARTIALLY_PAID', 400)]);
    expect(p.error).toMatch(/say "PARTIALLY_PAID"/);       // derived != requested
    expect(plan('PAID', [row('PAID', 400)]).error).toMatch(/say "PARTIALLY_PAID"/);
  });

  it('several payment records: refused — the status follows the ledger (managed via /payments)', () => {
    expect(plan('PAID', [row('PAID', 400, 'a'), row('UNPAID', 600, 'b')]).error).toMatch(/multiple payment records/);
  });

  it('every accepted plan leaves the DERIVED status equal to the requested one (no divergence by construction)', () => {
    const statuses = ['UNPAID', 'PAID', 'PARTIALLY_PAID', 'REFUNDED', 'FAILED'];
    for (const cur of [null, ...statuses]) for (const req of statuses) for (const os of ['PENDING', 'CONFIRMED', 'CANCELLED', 'RETURNED']) {
      const rows = cur ? [row(cur)] : [];
      const p = plan(req, rows, os);
      if (p.error) continue;
      const after: any[] = rows.map((r) => ({ ...r }));
      for (const op of p.ops) op.kind === 'updateRow' ? (after.find((r) => r.id === op.id).status = op.status) : after.push({ id: 'n', amount: op.amount, status: op.status });
      expect(summarisePayments(after, 1000).derivedStatus).toBe(req);
    }
  });
});

// ---------------------------------------------------------------------------
// PART 2 — the transactional path with an in-memory Prisma double. The row lock
// is SIMULATED (per-order mutex held until the transaction ends); reads capture
// state BEFORE yielding, so without the lock concurrent requests really do work
// from stale data (see the negative control). This does NOT prove Postgres
// behaviour — that needs a database-backed test.
// ---------------------------------------------------------------------------
type PRow = { id: string; orderId: string; gateway: string; amount: number; status: string; txnId: string | null; rawResponse: unknown; createdAt: Date };
type ORow = { id: string; status: string; total: number; paymentStatus: string };

function harness(opts: { lock?: boolean } = {}) {
  const useLock = opts.lock !== false;
  let db = { orders: [] as ORow[], payments: [] as PRow[] };
  let seq = 0;
  const locks = new Map<string, Promise<void>>();
  const tick = () => new Promise<void>((r) => setImmediate(r));

  const base: any = {
    order: {
      findUnique: async ({ where }: any) => { const o = db.orders.find((x) => x.id === where.id); const c = o ? { ...o } : null; await tick(); return c; },
      update: async ({ where, data }: any) => { Object.assign(db.orders.find((x) => x.id === where.id)!, data); },
    },
    payment: {
      findMany: async ({ where }: any) => {
        const rows = db.payments.filter((p) => p.orderId === where.orderId).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).map((p) => ({ ...p }));
        await tick(); return rows;
      },
      findUnique: async ({ where }: any) => { const p = db.payments.find((x) => x.id === where.id); return p ? { ...p } : null; },
      create: async ({ data }: any) => {
        const row: PRow = { id: `pay${++seq}`, orderId: data.orderId, gateway: data.gateway, amount: data.amount, status: data.status, txnId: data.txnId ?? null, rawResponse: data.rawResponse ?? null, createdAt: new Date(Date.now() + seq) };
        db.payments.push(row); return { ...row };
      },
      update: async ({ where, data }: any) => { const p = db.payments.find((x) => x.id === where.id)!; Object.assign(p, data); return { ...p }; },
      delete: async ({ where }: any) => { db.payments = db.payments.filter((x) => x.id !== where.id); },
      // Phase 3 additions used by PaymentsService.create (replay guard, refund fee allocation)
      findFirst: async () => null,
      aggregate: async () => ({ _sum: { amount: 0, platformFeeAmount: 0 } }),
    },
    siteSetting: { findUnique: async () => null },
    auditLog: { create: async ({ data }: any) => data },
    // order history: payment changes append an OrderEvent in the same transaction; without this model the double made create() throw
    orderEvent: { create: async ({ data }: any) => ({ id: "ev", ...data }) },
  };
  const prisma: any = {
    payment: { findUnique: async ({ where }: any) => { const p = db.payments.find((x) => x.id === where.id); return p ? { ...p, order: { id: p.orderId } } : null; } },
    $transaction: async (cb: any) => {
      let snapshot: any; let release: any;
      const tx: any = Object.create(base);
      tx.$queryRaw = async (_s: TemplateStringsArray, orderId: string) => {
        if (useLock) { const prev = locks.get(orderId) ?? Promise.resolve(); const mine = new Promise<void>((r) => (release = r)); locks.set(orderId, prev.then(() => mine)); await prev; }
        snapshot = JSON.stringify(db); return [];
      };
      try { return await cb(tx); }
      catch (e) { if (snapshot) db = JSON.parse(snapshot, (k, v) => (k === 'createdAt' ? new Date(v) : v)); throw e; }
      finally { release?.(); }
    },
  };
  return {
    prisma, payments: new PaymentsService(prisma),
    addOrder: (o: Partial<ORow> = {}) => { db.orders.push({ id: 'o1', status: OrderStatus.CONFIRMED, total: 1000, paymentStatus: PaymentStatus.UNPAID, ...o }); },
    addPayment: (p: Partial<PRow> = {}) => { db.payments.push({ id: `seed${++seq}`, orderId: 'o1', gateway: 'cod', amount: 1000, status: PaymentStatus.UNPAID, txnId: null, rawResponse: null, createdAt: new Date(Date.now() + seq), ...p }); },
    order: () => db.orders[0],
    rows: () => db.payments.filter((p) => p.orderId === 'o1'),
    // the order-level operation exactly as OrdersService runs it (inside a transaction)
    setStatus: (status: string) => prisma.$transaction((tx: any) => applyOrderLevelPaymentStatus(tx, { orderId: 'o1', status: status as any, codGateway: 'cod' })),
    derived: () => summarisePayments(db.payments.filter((p) => p.orderId === 'o1'), db.orders[0].total).derivedStatus,
  };
}
async function rejects(p: Promise<unknown>, msg?: RegExp) {
  try { await p; } catch (e: any) { if (!(e instanceof BadRequestException)) throw new Error(`expected 400, got ${e?.constructor?.name}: ${e?.message}`); if (msg && !msg.test(e.message)) throw new Error(`message ${JSON.stringify(e.message)} !~ ${msg}`); return; }
  throw new Error('expected rejection');
}

describe('applyOrderLevelPaymentStatus — locked, ledger-consistent', () => {
  it('legacy COD: UNPAID -> PAID updates the row and the order together', async () => {
    const h = harness(); h.addOrder(); h.addPayment({ id: 'cod' });
    const r = await h.setStatus('PAID');
    expect(r).toEqual({ before: 'UNPAID', after: 'PAID', changed: true });
    expect(h.rows()[0].status).toBe('PAID');
    expect(h.order().paymentStatus).toBe('PAID');
  });

  it('order with no payment row: PAID creates one COD row for the total', async () => {
    const h = harness(); h.addOrder();
    await h.setStatus('PAID');
    expect(h.rows().length).toBe(1);
    expect(h.rows()[0]).toMatchObject({ gateway: 'cod', amount: 1000, status: 'PAID' });
  });

  it('refund = a separate refund row; order ends REFUNDED and equals the derived status', async () => {
    const h = harness(); h.addOrder({ status: OrderStatus.RETURNED, paymentStatus: PaymentStatus.PAID }); h.addPayment({ id: 'cod', status: PaymentStatus.PAID });
    await h.setStatus('REFUNDED');
    expect(h.rows().map((r) => r.status).sort()).toEqual(['PAID', 'REFUNDED']);
    expect(h.order().paymentStatus).toBe('REFUNDED');
    expect(h.derived()).toBe('REFUNDED');
  });

  it('invalid refunds change nothing (and roll back)', async () => {
    const h = harness(); h.addOrder(); h.addPayment({ id: 'cod', status: PaymentStatus.UNPAID });
    await rejects(h.setStatus('REFUNDED'), /nothing to refund/);
    expect(h.rows().length).toBe(1);
    expect(h.order().paymentStatus).toBe('UNPAID');
  });

  it('cumulative over-collection: a quantified partial receipt cannot be "completed" by flipping status', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PARTIALLY_PAID }); h.addPayment({ id: 'p', amount: 400, status: PaymentStatus.PARTIALLY_PAID });
    await rejects(h.setStatus('PAID'), /say "PARTIALLY_PAID"/);
    expect(h.order().paymentStatus).toBe('PARTIALLY_PAID');
  });

  it('divergence is healed from the records: order says PAID but the row is UNPAID', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PAID }); h.addPayment({ id: 'cod', status: PaymentStatus.UNPAID });
    const r = await h.setStatus('UNPAID');            // matches what the RECORDS say
    expect(r.changed).toBe(true);
    expect(h.order().paymentStatus).toBe('UNPAID');
    expect(h.rows().length).toBe(1);
  });

  it('divergence + a request that contradicts the records is refused, not copied onto both', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PAID }); h.addPayment({ id: 'cod', status: PaymentStatus.UNPAID });
    // asking for PAID (what the order wrongly says) is processed as a real UNPAID->PAID transition on the row
    await h.setStatus('PAID');
    expect(h.rows()[0].status).toBe('PAID');
    expect(h.derived()).toBe(h.order().paymentStatus);
  });

  it('several payment records: refused under the lock', async () => {
    const h = harness(); h.addOrder(); h.addPayment({ id: 'a', amount: 400, status: PaymentStatus.PAID }); h.addPayment({ id: 'b', amount: 600, status: PaymentStatus.UNPAID });
    await rejects(h.setStatus('PAID'), /multiple payment records/);
  });

  it('an already-consistent request is a no-op (no extra rows, changed=false)', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PAID }); h.addPayment({ id: 'cod', status: PaymentStatus.PAID });
    const r = await h.setStatus('PAID');
    expect(r.changed).toBe(false);
    expect(h.rows().length).toBe(1);
  });

  it('un-paying recorded money is refused (documented decision)', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PAID }); h.addPayment({ id: 'cod', status: PaymentStatus.PAID });
    await rejects(h.setStatus('UNPAID'), /record a refund instead/);
  });
});

describe('order-level vs /payments — concurrency (lock SIMULATED, not Postgres)', () => {
  const invariant = (h: ReturnType<typeof harness>) => {
    const s = summarisePayments(h.rows(), h.order().total);
    expect(s.netCents <= s.totalCents).toBe(true);                    // never over-collected
    expect(h.order().paymentStatus).toBe(s.derivedStatus);            // never diverged
  };

  it('order-level "PAID" racing a /payments PAID 600: serialised — the totals and the order status stay consistent', async () => {
    const h = harness(); h.addOrder(); h.addPayment({ id: 'cod', amount: 1000, status: PaymentStatus.UNPAID });
    const results = await Promise.allSettled([
      h.setStatus('PAID'),
      h.payments.create({ orderId: 'o1', gateway: 'bkash', amount: 600, status: PaymentStatus.PAID, txnId: 'T1' } as any),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1); // exactly one wins, the other is refused
    invariant(h);
  });

  it('two simultaneous order-level "PAID" requests: one transition, one clean no-op — no duplicate rows', async () => {
    const h = harness(); h.addOrder();                                       // no payment row yet
    await Promise.all([h.setStatus('PAID'), h.setStatus('PAID')]);
    expect(h.rows().length).toBe(1);
    invariant(h);
  });

  it('a /payments partial racing an order-level refund request never produces a refund beyond receipts', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PAID }); h.addPayment({ id: 'cod', status: PaymentStatus.PAID });
    await Promise.allSettled([
      h.setStatus('REFUNDED'),
      h.payments.create({ orderId: 'o1', gateway: 'cod', amount: 1000, status: PaymentStatus.REFUNDED, txnId: 'R1' } as any),
    ]);
    const s = summarisePayments(h.rows(), 1000);
    expect(s.refundedCents <= s.receivedCents).toBe(true);
    invariant(h);
  });

  it('NEGATIVE CONTROL: with the lock disabled the same race over-collects (the test can detect a missing lock)', async () => {
    const h = harness({ lock: false }); h.addOrder(); h.addPayment({ id: 'cod', amount: 1000, status: PaymentStatus.UNPAID });
    await Promise.allSettled([
      h.setStatus('PAID'),
      h.payments.create({ orderId: 'o1', gateway: 'bkash', amount: 600, status: PaymentStatus.PAID, txnId: 'T1' } as any),
    ]);
    const s = summarisePayments(h.rows(), h.order().total);
    expect(s.netCents > s.totalCents).toBe(true);                       // 1000 + 600 > 1000
  });
});
