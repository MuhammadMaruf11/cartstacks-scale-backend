import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { OrderStatus, PaymentStatus } from '@prisma/client';
import { PaymentsService } from './payments.service';

// ---------------------------------------------------------------------------
// Test double: a tiny in-memory database implementing ONLY the Prisma calls
// PaymentsService makes.
//  * $transaction() snapshots state and restores it if the callback throws, so
//    "rolled back" is observable.
//  * `tx.$queryRaw` (the SELECT … FOR UPDATE) SIMULATES the Postgres row lock
//    with a per-order mutex held until the transaction ends. `yieldEvery`
//    forces an event-loop turn inside reads so that, WITHOUT the lock, two
//    concurrent requests really do interleave (see the negative control).
// This verifies PaymentsService's own logic and its use of the lock. It does
// NOT prove Postgres isolation behaviour — that needs a DB-backed test.
// ---------------------------------------------------------------------------
type PRow = {
  id: string; orderId: string; gateway: string; amount: number; status: string; txnId: string | null; rawResponse: unknown; createdAt: Date;
  // accounting columns (Phase 3)
  recordedById?: string | null; source?: string | null; reason?: string | null; idempotencyKey?: string | null; platformFeeAmount?: number | null;
};
type ORow = { id: string; status: string; total: number; paymentStatus: string; platformFee?: number };

function harness(opts: { lock?: boolean } = {}) {
  const useLock = opts.lock !== false;
  let db = { orders: [] as ORow[], payments: [] as PRow[] };
  const audits: any[] = [];
  let eventSeq = 0;
  let policySetting: unknown = undefined; // value of the platform_fee_refund_policy setting (undefined = missing)
  let seq = 0;
  const locks = new Map<string, Promise<void>>();
  const log: string[] = [];
  const tick = () => new Promise<void>((r) => setImmediate(r));

  const tx: any = {
    order: {
      findUnique: async ({ where }: any) => {
        log.push('order.read');
        // Capture the row BEFORE yielding: the caller then holds a result that
        // can already be stale when it resumes (what a real read under
        // READ COMMITTED without a lock looks like).
        const o = db.orders.find((x) => x.id === where.id);
        const copy = o ? { ...o } : null;
        await tick();
        return copy;
      },
      update: async ({ where, data }: any) => {
        log.push('order.update');
        const o = db.orders.find((x) => x.id === where.id)!;
        Object.assign(o, data);
        return { ...o };
      },
    },
    payment: {
      findMany: async ({ where }: any) => {
        log.push('payment.readAll');
        const rows = db.payments.filter((p) => p.orderId === where.orderId).map((p) => ({ ...p }));
        await tick(); // stale-on-resume, see order.findUnique
        return rows;
      },
      findUnique: async ({ where }: any) => {
        const p = where.idempotencyKey !== undefined
          ? db.payments.find((x) => x.idempotencyKey === where.idempotencyKey)
          : db.payments.find((x) => x.id === where.id);
        return p ? { ...p, order: { id: p.orderId } } : null;
      },
      findFirst: async ({ where }: any) => {
        const p = db.payments.find(
          (x) => x.orderId === where.orderId && x.gateway === where.gateway && x.status === where.status &&
            Number(x.amount) === Number(where.amount) && x.createdAt >= where.createdAt.gte,
        );
        return p ? { id: p.id } : null;
      },
      aggregate: async ({ where }: any) => {
        const rows = db.payments.filter((x) => x.orderId === where.orderId && x.status === where.status);
        return { _sum: {
          amount: rows.reduce((n, r) => n + Number(r.amount), 0),
          platformFeeAmount: rows.reduce((n, r) => n + Number(r.platformFeeAmount ?? 0), 0),
        } };
      },
      create: async ({ data }: any) => {
        log.push('payment.create');
        if (data.txnId && db.payments.some((p) => p.txnId === data.txnId)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: ['txnId'] } });
        }
        if (data.idempotencyKey && db.payments.some((p) => p.idempotencyKey === data.idempotencyKey)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: ['idempotencyKey'] } });
        }
        const row: PRow = {
          id: `pay${++seq}`, orderId: data.orderId, gateway: data.gateway, amount: data.amount,
          status: data.status, txnId: data.txnId ?? null, rawResponse: data.rawResponse ?? null, createdAt: new Date(),
          recordedById: data.recordedById ?? null, source: data.source ?? null, reason: data.reason ?? null,
          idempotencyKey: data.idempotencyKey ?? null, platformFeeAmount: data.platformFeeAmount ?? null,
        };
        db.payments.push(row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const p = db.payments.find((x) => x.id === where.id)!;
        Object.assign(p, data);
        return { ...p };
      },
      delete: async ({ where }: any) => {
        db.payments = db.payments.filter((x) => x.id !== where.id);
      },
    },
    siteSetting: {
      findUnique: async () => (policySetting === undefined ? null : { value: policySetting }),
    },
    auditLog: {
      create: async ({ data }: any) => { audits.push(data); return data; },
    },
    // order history (11EB+): payment changes append an OrderEvent in the same transaction; the double only needs to accept it
    orderEvent: { create: async ({ data }: any) => ({ id: `ev-${++eventSeq}`, ...data }) },
  };

  const prisma: any = {
    payment: {
      findUnique: async ({ where }: any) => {
        const p = db.payments.find((x) => x.id === where.id);
        return p ? { ...p, order: { id: p.orderId } } : null;
      },
    },
    $transaction: async (cb: any) => {
      // The rollback snapshot is taken AFTER the lock is acquired (like a real
      // transaction that only sees committed rows once it holds the lock).
      // `any`: assigned inside closures, so strict control-flow analysis would
      // otherwise narrow them to `undefined`/`never` at the use sites below.
      let snapshot: any;
      let release: any;
      const txi: any = Object.create(tx);
      txi.$queryRaw = async (s: TemplateStringsArray, orderId: string) => {
        log.push('lock');
        if (useLock) {
          const prev = locks.get(orderId) ?? Promise.resolve();
          const mine = new Promise<void>((r) => (release = r));
          locks.set(orderId, prev.then(() => mine));
          await prev;
        }
        snapshot = JSON.stringify(db);
        return [];
      };
      try {
        return await cb(txi);
      } catch (e) {
        if (snapshot) db = JSON.parse(snapshot, (k, v) => (k === 'createdAt' ? new Date(v) : v));
        throw e;
      } finally {
        release?.();
      }
    },
  };

  const addOrder = (o: Partial<ORow> = {}) => {
    const row: ORow = { id: 'o1', status: OrderStatus.CONFIRMED, total: 1000, paymentStatus: PaymentStatus.UNPAID, ...o };
    db.orders.push(row);
    return row;
  };
  const addPayment = (p: Partial<PRow> = {}) => {
    const row: PRow = { id: `seed${++seq}`, orderId: 'o1', gateway: 'cod', amount: 1000, status: PaymentStatus.UNPAID, txnId: null, rawResponse: null, createdAt: new Date(), ...p };
    db.payments.push(row);
    return row;
  };
  return {
    service: new PaymentsService(prisma),
    addOrder, addPayment, log, audits,
    setPolicy: (v: unknown) => { policySetting = v; },
    order: (id = 'o1') => db.orders.find((o) => o.id === id)!,
    payments: (id = 'o1') => db.payments.filter((p) => p.orderId === id),
  };
}

async function rejects(p: Promise<unknown>, type: any, msg?: RegExp) {
  try {
    await p;
  } catch (e: any) {
    if (!(e instanceof type)) throw new Error(`expected ${type.name}, got ${e?.constructor?.name}: ${e?.message}`);
    if (msg && !msg.test(String(e.message))) throw new Error(`message ${JSON.stringify(e.message)} !~ ${msg}`);
    return;
  }
  throw new Error('expected the call to reject, but it resolved');
}

const base = { orderId: 'o1', gateway: 'bkash' };

describe('PaymentsService.create — ledger + order sync', () => {
  it('locks the order row BEFORE reading order/payments, in the same transaction', async () => {
    const h = harness(); h.addOrder();
    await h.service.create({ ...base, amount: 400, status: PaymentStatus.PARTIALLY_PAID } as any);
    expect(h.log[0]).toBe('lock');
    expect(h.log.indexOf('lock') < h.log.indexOf('order.read')).toBe(true);
    expect(h.log.indexOf('lock') < h.log.indexOf('payment.readAll')).toBe(true);
  });

  it('partial then remainder: order goes UNPAID -> PARTIALLY_PAID -> PAID from the history', async () => {
    const h = harness(); h.addOrder();
    await h.service.create({ ...base, amount: 400, status: PaymentStatus.PARTIALLY_PAID } as any);
    expect(h.order().paymentStatus).toBe(PaymentStatus.PARTIALLY_PAID);
    await h.service.create({ ...base, amount: 600, status: PaymentStatus.PAID, txnId: 'T2' } as any);
    expect(h.order().paymentStatus).toBe(PaymentStatus.PAID);
  });

  it('a pending (UNPAID) payment does not change a PARTIALLY_PAID order', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PARTIALLY_PAID });
    h.addPayment({ id: 'p1', amount: 400, status: PaymentStatus.PARTIALLY_PAID });
    await h.service.create({ ...base, amount: 600 } as any);
    expect(h.order().paymentStatus).toBe(PaymentStatus.PARTIALLY_PAID);
  });

  it('rejects cumulative receipts above the order total and changes nothing', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PARTIALLY_PAID });
    h.addPayment({ id: 'p1', amount: 700, status: PaymentStatus.PARTIALLY_PAID });
    await rejects(h.service.create({ ...base, amount: 400, status: PaymentStatus.PAID } as any), BadRequestException, /exceed the order total by 100\.00/);
    expect(h.payments().length).toBe(1);
    expect(h.order().paymentStatus).toBe(PaymentStatus.PARTIALLY_PAID);
  });

  it('rejects a single amount above the total, zero money rows, and partials >= total', async () => {
    const h = harness(); h.addOrder();
    await rejects(h.service.create({ ...base, amount: 1000.01 } as any), BadRequestException, /exceeds the order total/);
    await rejects(h.service.create({ ...base, amount: 0, status: PaymentStatus.PAID } as any), BadRequestException, /greater than zero/);
    await rejects(h.service.create({ ...base, amount: 1000, status: PaymentStatus.PARTIALLY_PAID } as any), BadRequestException, /less than the order total/);
  });

  it('keeps cancelled / failed-delivery / returned restrictions for receipts', async () => {
    for (const status of [OrderStatus.CANCELLED, OrderStatus.FAILED_DELIVERY, OrderStatus.RETURNED]) {
      const h = harness(); h.addOrder({ status });
      await rejects(h.service.create({ ...base, amount: 100, status: PaymentStatus.PAID } as any), BadRequestException, /Cannot record a payment/);
      await rejects(h.service.create({ ...base, amount: 100, status: PaymentStatus.PARTIALLY_PAID } as any), BadRequestException, /Cannot record a payment/);
    }
  });

  it('allows a refund on a returned order, bounded by money received', async () => {
    const h = harness(); h.addOrder({ status: OrderStatus.RETURNED, paymentStatus: PaymentStatus.PAID });
    h.addPayment({ id: 'p1', amount: 1000, status: PaymentStatus.PAID });
    await rejects(h.service.create({ ...base, amount: 1200, status: PaymentStatus.REFUNDED } as any), BadRequestException);
    await h.service.create({ ...base, amount: 1000, status: PaymentStatus.REFUNDED } as any);
    expect(h.order().paymentStatus).toBe(PaymentStatus.REFUNDED);
  });

  it('a refund larger than what was received is rejected', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PARTIALLY_PAID });
    h.addPayment({ id: 'p1', amount: 300, status: PaymentStatus.PARTIALLY_PAID });
    await rejects(h.service.create({ ...base, amount: 500, status: PaymentStatus.REFUNDED } as any), BadRequestException, /exceeds the money received/);
  });

  it('unknown order -> 400 (existing contract); duplicate txnId -> 409', async () => {
    const h = harness(); h.addOrder();
    await rejects(h.service.create({ ...base, orderId: 'nope', amount: 1 } as any), BadRequestException, /Order not found/);
    await h.service.create({ ...base, amount: 100, status: PaymentStatus.PARTIALLY_PAID, txnId: 'DUP' } as any);
    await rejects(h.service.create({ ...base, amount: 100, status: PaymentStatus.PARTIALLY_PAID, txnId: 'DUP' } as any), ConflictException);
    expect(h.payments().length).toBe(1);
  });
});

describe('PaymentsService.update — derived, not copied', () => {
  it('editing ONE payment to PAID does not mark a partly-paid order PAID', async () => {
    const h = harness(); h.addOrder();
    h.addPayment({ id: 'p1', amount: 300, status: PaymentStatus.UNPAID });
    await h.service.update('p1', { status: PaymentStatus.PAID } as any);
    // old behaviour: order.paymentStatus = PAID (copied from the edited row)
    expect(h.order().paymentStatus).toBe(PaymentStatus.PARTIALLY_PAID);
  });

  it('legacy COD row (amount = total): UNPAID -> PAID gives PAID', async () => {
    const h = harness(); h.addOrder();
    h.addPayment({ id: 'cod', amount: 1000, status: PaymentStatus.UNPAID });
    await h.service.update('cod', { status: PaymentStatus.PAID } as any);
    expect(h.order().paymentStatus).toBe(PaymentStatus.PAID);
  });

  it('refuses to flip a full-amount legacy row to PAID when a partial receipt exists (would exceed total)', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PARTIALLY_PAID });
    h.addPayment({ id: 'p1', amount: 400, status: PaymentStatus.PARTIALLY_PAID });
    h.addPayment({ id: 'cod', amount: 1000, status: PaymentStatus.UNPAID });
    await rejects(h.service.update('cod', { status: PaymentStatus.PAID } as any), BadRequestException, /exceed the order total by 400\.00/);
    expect(h.payments().find((p) => p.id === 'cod')!.status).toBe(PaymentStatus.UNPAID);
  });

  it('refunds are separate rows: partial refund keeps PARTIALLY_PAID, full refund -> REFUNDED', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PAID });
    h.addPayment({ id: 'a', amount: 600, status: PaymentStatus.PAID });
    h.addPayment({ id: 'b', amount: 400, status: PaymentStatus.PAID });
    await h.service.create({ ...base, amount: 400, status: PaymentStatus.REFUNDED, txnId: 'R1' } as any);
    expect(h.order().paymentStatus).toBe(PaymentStatus.PARTIALLY_PAID);
    await h.service.create({ ...base, amount: 600, status: PaymentStatus.REFUNDED, txnId: 'R2' } as any);
    expect(h.order().paymentStatus).toBe(PaymentStatus.REFUNDED);
    // received 1000 / refunded 1000 — nothing is subtracted twice
    expect(h.payments().filter((p) => p.status === PaymentStatus.PAID).length).toBe(2);
  });

  it('an existing payment cannot be converted into a refund', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PAID });
    h.addPayment({ id: 'a', amount: 1000, status: PaymentStatus.PAID });
    await rejects(h.service.update('a', { status: PaymentStatus.REFUNDED } as any), BadRequestException, /separate REFUNDED payment/);
    expect(h.order().paymentStatus).toBe(PaymentStatus.PAID);
  });

  it('cannot un-pay recorded money, cannot change a refund, cannot receive on a cancelled order', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PAID });
    h.addPayment({ id: 'a', amount: 1000, status: PaymentStatus.PAID });
    await rejects(h.service.update('a', { status: PaymentStatus.UNPAID } as any), BadRequestException, /record a refund/);
    await h.service.create({ ...base, amount: 1000, status: PaymentStatus.REFUNDED, txnId: 'R1' } as any);
    const refund = h.payments().find((p) => p.status === PaymentStatus.REFUNDED)!;
    await rejects(h.service.update(refund.id, { status: PaymentStatus.PAID } as any), BadRequestException, /final/);

    const c = harness(); c.addOrder({ status: OrderStatus.CANCELLED });
    c.addPayment({ id: 'x', amount: 1000, status: PaymentStatus.UNPAID });
    await rejects(c.service.update('x', { status: PaymentStatus.PAID } as any), BadRequestException, /Cannot record a payment/);
  });

  it('settled gateway evidence cannot be overwritten', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.PAID });
    h.addPayment({ id: 'a', amount: 1000, status: PaymentStatus.PAID, txnId: 'T1', rawResponse: { ok: 1 } });
    await rejects(h.service.update('a', { txnId: 'T2' } as any), BadRequestException, /cannot be changed/);
    await rejects(h.service.update('a', { rawResponse: { ok: 0 } } as any), BadRequestException, /cannot be overwritten/);
  });

  it('unknown payment -> 404', async () => {
    const h = harness(); h.addOrder();
    await rejects(h.service.update('missing', { status: PaymentStatus.PAID } as any), NotFoundException);
  });
});

describe('PaymentsService.remove — financial records are kept', () => {
  it('refuses to delete money rows and rows with gateway evidence', async () => {
    const h = harness(); h.addOrder();
    h.addPayment({ id: 'm', amount: 100, status: PaymentStatus.PARTIALLY_PAID });
    h.addPayment({ id: 'f', amount: 100, status: PaymentStatus.FAILED, txnId: 'T9' });
    h.addPayment({ id: 'r', amount: 100, status: PaymentStatus.UNPAID, rawResponse: { a: 1 } });
    for (const id of ['m', 'f', 'r']) await rejects(h.service.remove(id), BadRequestException, /cannot be deleted/);
    expect(h.payments().length).toBe(3);
  });
  it('allows removing a bare, never-settled placeholder and re-derives the order', async () => {
    const h = harness(); h.addOrder({ paymentStatus: PaymentStatus.UNPAID });
    h.addPayment({ id: 'u', amount: 1000, status: PaymentStatus.UNPAID });
    await h.service.remove('u');
    expect(h.payments().length).toBe(0);
    expect(h.order().paymentStatus).toBe(PaymentStatus.UNPAID);
  });
});

describe('PaymentsService — concurrency (lock SIMULATED, not Postgres)', () => {
  it('two simultaneous PAID 600 requests on a 1000 order: exactly one wins', async () => {
    const h = harness(); h.addOrder();
    const results = await Promise.allSettled([
      h.service.create({ ...base, amount: 600, status: PaymentStatus.PAID, txnId: 'A' } as any),
      h.service.create({ ...base, amount: 600, status: PaymentStatus.PAID, txnId: 'B' } as any),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect(results.filter((r) => r.status === 'rejected').length).toBe(1);
    expect(h.payments().length).toBe(1);
    expect(h.order().paymentStatus).toBe(PaymentStatus.PARTIALLY_PAID);
  });

  it('five simultaneous PAID 300 requests on a 1000 order: at most 3 succeed (never above the total)', async () => {
    const h = harness(); h.addOrder();
    const results = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((i) => h.service.create({ ...base, amount: 300, status: PaymentStatus.PARTIALLY_PAID, txnId: `T${i}` } as any)),
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    expect(ok).toBe(3);
    expect(h.payments().reduce((s, p) => s + p.amount, 0)).toBe(900);
  });

  it('NEGATIVE CONTROL: with the lock disabled the same race over-collects (proves the test can detect it)', async () => {
    const h = harness({ lock: false }); h.addOrder();
    await Promise.allSettled([
      h.service.create({ ...base, amount: 600, status: PaymentStatus.PAID, txnId: 'A' } as any),
      h.service.create({ ...base, amount: 600, status: PaymentStatus.PAID, txnId: 'B' } as any),
    ]);
    expect(h.payments().reduce((s, p) => s + p.amount, 0)).toBe(1200); // 1200 > 1000 total
  });

  it('a failed validation rolls the whole transaction back (no row, order untouched)', async () => {
    const h = harness(); h.addOrder();
    await rejects(h.service.create({ ...base, amount: 5000 } as any), BadRequestException);
    expect(h.payments().length).toBe(0);
    expect(h.order().paymentStatus).toBe(PaymentStatus.UNPAID);
  });
});

// ---------------------------------------------------------------------------
// ACCOUNTING (Phase 3): refunds with fee portion, idempotency, duplicates, audit
// (same in-memory harness; the lock is SIMULATED, so this proves the service's
// own logic, not Postgres isolation)
// ---------------------------------------------------------------------------
describe('Accounting — receipts, refunds, idempotency, audit', () => {
  const paidFeeOrder = () => {
    const h = harness();
    h.addOrder({ id: 'o1', status: OrderStatus.COMPLETED, total: 2065, paymentStatus: PaymentStatus.PAID, platformFee: 5 });
    h.addPayment({ id: 'cod', amount: 2065, status: PaymentStatus.PAID });
    return h;
  };
  const refund = (h: ReturnType<typeof harness>, over: any = {}) =>
    h.service.create(
      { orderId: 'o1', gateway: 'cod', amount: 100, status: PaymentStatus.REFUNDED, reason: 'customer returned item', idempotencyKey: `k-${Math.random()}`, ...over } as any,
      'admin1',
    );

  it('a refund records who, why, where from, the retry key and the fee portion — and one audit row', async () => {
    const h = paidFeeOrder(); h.setPolicy({ policy: 'MANUAL' });
    const row = await refund(h, { amount: 100, platformFeeAmount: 0, idempotencyKey: 'key-0001' });
    expect(row).toMatchObject({ recordedById: 'admin1', source: 'ADMIN_PAYMENTS', reason: 'customer returned item', idempotencyKey: 'key-0001', platformFeeAmount: 0 });
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({ action: 'payment.refund_recorded', module: 'payments', actorId: 'admin1', entityId: row.id });
    expect(JSON.stringify(h.audits[0])).not.toMatch(/phone|address|email/i); // no customer data in the audit
  });

  it('repeating the SAME refund request (same key) returns the original row and records nothing twice', async () => {
    const h = paidFeeOrder(); h.setPolicy({ policy: 'MANUAL' });
    const a = await refund(h, { amount: 500, platformFeeAmount: 0, idempotencyKey: 'key-same-1' });
    const b = await refund(h, { amount: 500, platformFeeAmount: 0, idempotencyKey: 'key-same-1' });
    expect(b.id).toBe(a.id);
    expect(h.payments().filter((p) => p.status === 'REFUNDED')).toHaveLength(1);
    expect(h.audits).toHaveLength(1);
  });

  it('the same key with a DIFFERENT amount is a conflict, not a second refund', async () => {
    const h = paidFeeOrder(); h.setPolicy({ policy: 'MANUAL' });
    await refund(h, { amount: 500, platformFeeAmount: 0, idempotencyKey: 'key-diff-1' });
    await rejects(refund(h, { amount: 600, platformFeeAmount: 0, idempotencyKey: 'key-diff-1' }), ConflictException, /different payment/);
    expect(h.payments().filter((p) => p.status === 'REFUNDED')).toHaveLength(1);
  });

  it('two simultaneous submissions of one refund end with exactly ONE refund row', async () => {
    const h = paidFeeOrder(); h.setPolicy({ policy: 'MANUAL' });
    const req = () => refund(h, { amount: 1000, platformFeeAmount: 0, idempotencyKey: 'key-race-01' });
    const [x, y] = await Promise.allSettled([req(), req()]);
    expect(x.status).toBe('fulfilled'); expect(y.status).toBe('fulfilled');
    expect(h.payments().filter((p) => p.status === 'REFUNDED')).toHaveLength(1);
  });

  it('MANUAL policy: the fee portion must be stated explicitly; 0 keeps the fee; the fee can be refunded once', async () => {
    const h = paidFeeOrder(); h.setPolicy({ policy: 'MANUAL' });
    await rejects(refund(h, { amount: 100 }), BadRequestException, /State how much of this refund is the platform fee/);
    expect(h.payments().filter((p) => p.status === 'REFUNDED')).toHaveLength(0);
    expect(h.audits).toHaveLength(0); // a refused refund leaves no financial trace
    const full = await refund(h, { amount: 2065, platformFeeAmount: 5 });
    expect(full.platformFeeAmount).toBe(5);
    expect(h.order().paymentStatus).toBe('REFUNDED');
    await rejects(refund(h, { amount: 1, platformFeeAmount: 0 }), BadRequestException, /exceeds the money received/);
  });

  it('MANUAL: the fee portion cannot exceed the refund, the fee, or what is left of the fee', async () => {
    const h = paidFeeOrder(); h.setPolicy({ policy: 'MANUAL' });
    await rejects(refund(h, { amount: 3, platformFeeAmount: 4 }), BadRequestException, /cannot exceed the refund/);
    await rejects(refund(h, { amount: 100, platformFeeAmount: 6 }), BadRequestException, /Only 5\.00/);
    await refund(h, { amount: 100, platformFeeAmount: 3 });
    await rejects(refund(h, { amount: 100, platformFeeAmount: 3 }), BadRequestException, /Only 2\.00/);
  });

  it('missing policy setting defaults to MANUAL (never an automatic fee decision)', async () => {
    const h = paidFeeOrder(); // setting absent
    await rejects(refund(h, { amount: 100 }), BadRequestException, /State how much/);
  });

  it('RETAIN_FEE: refunds stop at received − fee; the fee cannot be claimed; status stays PARTIALLY_PAID (documented limitation)', async () => {
    const h = paidFeeOrder(); h.setPolicy({ policy: 'RETAIN_FEE' });
    await rejects(refund(h, { amount: 2065 }), BadRequestException, /exceeds the refundable amount.*retained/);
    await rejects(refund(h, { amount: 100, platformFeeAmount: 5 }), BadRequestException, /RETAIN_FEE/);
    const r = await refund(h, { amount: 2060 });
    expect(r.platformFeeAmount).toBe(0);
    expect(h.order().paymentStatus).toBe('PARTIALLY_PAID'); // 5 BDT still held
  });

  it('REFUND_FEE: goods first, fee last; the derived portion is stored; no double fee refund', async () => {
    const h = paidFeeOrder(); h.setPolicy({ policy: 'REFUND_FEE' });
    const a = await refund(h, { amount: 1000 });
    expect(a.platformFeeAmount).toBe(0);
    const b = await refund(h, { amount: 1065 });
    expect(b.platformFeeAmount).toBe(5);
    expect(h.order().paymentStatus).toBe('REFUNDED');
    await rejects(refund(h, { amount: 1 }), BadRequestException, /exceeds the money received/);
  });

  it('partial refunds accumulate against the money received, never above it', async () => {
    const h = harness(); h.addOrder({ id: 'o1', status: OrderStatus.COMPLETED, total: 1000, paymentStatus: PaymentStatus.PAID, platformFee: 0 });
    h.addPayment({ id: 'cod', amount: 1000, status: PaymentStatus.PAID });
    await refund(h, { amount: 400 });
    expect(h.order().paymentStatus).toBe('PARTIALLY_PAID');
    await refund(h, { amount: 600 });
    expect(h.order().paymentStatus).toBe('REFUNDED');
    await rejects(refund(h, { amount: 0.01 }), BadRequestException, /exceeds the money received/);
  });

  it('a refund on an order that received nothing is refused (COD not yet collected)', async () => {
    const h = harness(); h.addOrder({ id: 'o1', status: OrderStatus.SHIPPED, total: 1000, paymentStatus: PaymentStatus.UNPAID, platformFee: 0 });
    h.addPayment({ id: 'cod', amount: 1000, status: PaymentStatus.UNPAID });
    await rejects(refund(h, { amount: 100 }), BadRequestException, /exceeds the money received/);
  });

  it('old orders (no platformFee column value) and admin orders (fee 0) behave as fee-less and cannot claim a fee portion', async () => {
    const h = harness(); h.addOrder({ id: 'o1', status: OrderStatus.COMPLETED, total: 1000, paymentStatus: PaymentStatus.PAID }); // platformFee undefined
    h.addPayment({ id: 'cod', amount: 1000, status: PaymentStatus.PAID });
    const r = await refund(h, { amount: 100 });
    expect(r.platformFeeAmount).toBe(0);
    await rejects(refund(h, { amount: 100, platformFeeAmount: 1 }), BadRequestException, /no platform fee/);
  });

  it('receipts: identical row within a minute without reference/key is refused; a reference or different amount is allowed', async () => {
    const h = harness(); h.addOrder({ id: 'o1', status: OrderStatus.CONFIRMED, total: 1000, paymentStatus: PaymentStatus.UNPAID, platformFee: 0 });
    await h.service.create({ orderId: 'o1', gateway: 'bkash', amount: 300, status: PaymentStatus.PAID } as any, 'admin1');
    await rejects(h.service.create({ orderId: 'o1', gateway: 'bkash', amount: 300, status: PaymentStatus.PAID } as any, 'admin1'), ConflictException, /identical payment/);
    await h.service.create({ orderId: 'o1', gateway: 'bkash', amount: 300, status: PaymentStatus.PAID, txnId: 'TX-2' } as any, 'admin1');
    await h.service.create({ orderId: 'o1', gateway: 'bkash', amount: 200, status: PaymentStatus.PAID } as any, 'admin1');
    expect(h.payments().filter((p) => p.status === 'PAID').reduce((n, p) => n + p.amount, 0)).toBe(800); // the refused duplicate was not counted
    expect(h.order().paymentStatus).toBe('PARTIALLY_PAID');
  });

  it('collection total is never double counted: replayed receipt (same key) adds nothing', async () => {
    const h = harness(); h.addOrder({ id: 'o1', status: OrderStatus.CONFIRMED, total: 1000, paymentStatus: PaymentStatus.UNPAID, platformFee: 0 });
    const dto: any = { orderId: 'o1', gateway: 'cod', amount: 400, status: PaymentStatus.PAID, idempotencyKey: 'rcpt-0001' };
    const a = await h.service.create(dto, 'admin1');
    const b = await h.service.create(dto, 'admin1');
    expect(b.id).toBe(a.id);
    expect(h.payments().filter((p) => p.status === 'PAID')).toHaveLength(1);
    expect(h.order().paymentStatus).toBe('PARTIALLY_PAID');
  });

  it('marking the COD row PAID records who collected it and audits it; evidence is not overwritten later', async () => {
    const h = harness(); h.addOrder({ id: 'o1', status: OrderStatus.SHIPPED, total: 1000, paymentStatus: PaymentStatus.UNPAID, platformFee: 0 });
    h.addPayment({ id: 'cod', amount: 1000, status: PaymentStatus.UNPAID });
    const u = await h.service.update('cod', { status: PaymentStatus.PAID } as any, 'admin7');
    expect(u).toMatchObject({ status: 'PAID', recordedById: 'admin7', source: 'ADMIN_PAYMENTS' });
    expect(h.audits.map((a) => a.action)).toEqual(['payment.receipt_recorded']);
    expect(h.order().paymentStatus).toBe('PAID');
  });
});
