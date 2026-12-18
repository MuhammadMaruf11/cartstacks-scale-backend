/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConflictException } from '@nestjs/common';
import { OrderImportService } from './order-import.service';

// PHASE 11DK - regression tests for the stock and financial rules of the EXISTING order CSV import.
// MOCKED-PRISMA UNIT TESTS (same style as 11DI / 11DJ): they prove control flow and exactly what is written. They do NOT
// prove real PostgreSQL behaviour (transaction rollback, the UNIQUE index, row locks, DECIMAL storage, concurrent requests).
//
// Every transaction / prisma client below is STRICT: touching any model outside the small allowed set is recorded in
// `touched` (and, because the model does not exist, the row would also fail). A stock, ledger, coupon, payment or e-mail
// write therefore cannot slip in unnoticed.

const TX_ALLOWED = new Set(['orderImportRow', 'order', 'orderEvent', 'productVariation', 'orderPlatform']);
const DB_ALLOWED = new Set(['orderImportBatch', 'orderImportRow', 'order', '$transaction']);
const strict = <T extends object>(target: T, allowed: Set<string>, touched: string[]): T =>
  new Proxy(target, {
    get(t, p) {
      if (typeof p === 'string' && !(p in t) && p !== 'then' && !allowed.has(p)) touched.push(p);
      return (t as any)[p];
    },
  });

const norm = (o: any = {}) => ({
  externalOrderId: 'EXT-1', customerName: 'Rahim Secret', customerPhone: '01712345678', customerEmail: null, shippingAddress: 'Somewhere 12',
  lines: [{ sku: 'S1', quantity: 2, unitPrice: 100 }], subtotal: 200, discountAmount: 0, deliveryCharge: 0, total: 200,
  externalStatus: 'delivered', externalPaymentStatus: 'paid', orderedAt: null, ...o,
});
const row = (n: number, o: any = {}, status = 'VALID', raw: any = {}) => ({ id: `r${n}`, rowNumber: n + 1, status, attempts: 0, raw, normalized: norm({ externalOrderId: `EXT-${n}`, ...o }) });

// ---------------------------------------------------------------------------------------------------------------------
// A small in-memory model of the rows / batch / orders that the import issues queries against (enough for confirm + retry).
// ---------------------------------------------------------------------------------------------------------------------
function world(seed: any[], opts: { failCreateFor?: Set<string>; existingOrders?: Set<string>; batchStatus?: string } = {}) {
  const touched: string[] = [];
  const rows: any[] = seed.map((r) => ({ errors: null, orderId: null, ...r }));
  const batch: any = { id: 'b1', source: 'Shop X', adapter: 'generic-v1', status: opts.batchStatus ?? 'PREVIEWED', validRows: rows.length, lockedAt: null, createdAt: new Date(), updatedAt: new Date(), completedAt: null };
  const orders = new Map<string, any>(); // externalOrderId -> created order data
  for (const e of opts.existingOrders ?? []) orders.set(e, { pre: true });
  const created: any[] = [];
  const events: any[] = [];
  const failCreate = opts.failCreateFor ?? new Set<string>();
  const sideEffects = { raw: jest.fn(), allocate: jest.fn() };

  const rawTx: any = {
    orderImportRow: {
      updateMany: jest.fn(async (a: any) => {
        const r = rows.find((x) => x.id === a.where.id);
        if (!r || !a.where.status.in.includes(r.status)) return { count: 0 };
        r.attempts += a.data.attempts.increment;
        return { count: 1 };
      }),
      update: jest.fn(async (a: any) => { Object.assign(rows.find((x) => x.id === a.where.id), { status: a.data.status, orderId: a.data.orderId, errors: null }); }),
    },
    order: {
      findFirst: jest.fn(async (a: any) => (orders.has(a.where.externalOrderId) ? { orderNumber: 'BK-000001' } : null)),
      create: jest.fn(async (a: any) => {
        if (failCreate.has(a.data.externalOrderId)) throw new Error('connection lost while inserting customerPhone 01712345678');
        orders.set(a.data.externalOrderId, a.data);
        created.push(a.data);
        return { id: `o-${a.data.externalOrderId}` };
      }),
    },
    orderEvent: { create: jest.fn(async (a: any) => { events.push(a.data); return { id: 'e' }; }) },
    productVariation: {
      findMany: jest.fn(async () => [
        { id: 'v1', sku: 'S1', productId: 'p1', product: { id: 'p1', name: 'P1' } },
        { id: 'v2', sku: 'S2', productId: 'p2', product: { id: 'p2', name: 'P2' } },
      ]),
    },
    $queryRaw: sideEffects.raw, $executeRaw: sideEffects.raw,
  };
  const tx = strict(rawTx, TX_ALLOWED, touched);

  const cmp = (a: any, b: any, ob: any[]) => { for (const o of ob) { const [k, d] = Object.entries(o)[0] as [string, string]; if (a[k] !== b[k]) return (a[k] < b[k] ? -1 : 1) * (d === 'asc' ? 1 : -1); } return 0; };
  const rawPrisma: any = {
    orderImportBatch: {
      updateMany: jest.fn(async (a: any) => {
        if (a.data.status === 'PROCESSING' && a.where.AND) {
          const allowed = a.where.AND[0].OR.map((g: any) => g.status);
          if (!allowed.includes(batch.status) || batch.lockedAt) return { count: 0 };
          if (a.where.validRows && !(batch.validRows > 0)) return { count: 0 };
          Object.assign(batch, { status: 'PROCESSING', lockedAt: a.data.lockedAt }); return { count: 1 };
        }
        if (a.where.lockedAt instanceof Date) {
          if (!batch.lockedAt || batch.lockedAt.getTime() !== a.where.lockedAt.getTime()) return { count: 0 };
          Object.assign(batch, a.data); return { count: 1 };
        }
        return { count: 0 };
      }),
      findUnique: jest.fn(async () => ({ ...batch })),
      findUniqueOrThrow: jest.fn(async () => ({ ...batch })),
    },
    orderImportRow: {
      count: jest.fn(async () => 0),
      findMany: jest.fn(async (a: any) => {
        let r = rows.filter((x) => a.where.status.in.includes(x.status));
        if (a.where.rowNumber?.gt !== undefined) r = r.filter((x) => x.rowNumber > a.where.rowNumber.gt);
        if (a.where.id?.notIn) r = r.filter((x) => !a.where.id.notIn.includes(x.id));
        const ob = Array.isArray(a.orderBy) ? a.orderBy : [a.orderBy];
        return r.sort((x, y) => cmp(x, y, ob)).slice(0, a.take).map((x) => ({ ...x }));
      }),
      groupBy: jest.fn(async () => { const m = new Map<string, number>(); rows.forEach((r) => m.set(r.status, (m.get(r.status) ?? 0) + 1)); return [...m].map(([status, c]) => ({ status, _count: { _all: c } })); }),
      updateMany: jest.fn(async (a: any) => { const r = rows.find((x) => x.id === a.where.id); if (!r || r.status === 'IMPORTED') return { count: 0 }; r.status = a.data.status; r.errors = a.data.errors; if (a.data.attempts) r.attempts += a.data.attempts.increment; return { count: 1 }; }),
    },
    order: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn(async (fn: any) => {
      const snap = JSON.stringify(rows); // a failed row transaction rolls back what it wrote (the claim's attempts increment)
      try { return await fn(tx); } catch (e) { JSON.parse(snap).forEach((s: any, i: number) => Object.assign(rows[i], { attempts: s.attempts, status: s.status })); throw e; }
    }),
  };
  const prisma = strict(rawPrisma, DB_ALLOWED, touched);
  const audit: any = { record: jest.fn() };
  const svc = new OrderImportService(prisma, { userHasPermission: jest.fn(async () => true) } as any, audit);
  jest.spyOn(require('../numbering/order-number.db'), 'allocateOrderNumber').mockImplementation(async () => { sideEffects.allocate(); return { orderNumber: `BK-${100 + created.length}`, source: 'GENERATED', externalOrderNumber: null, scope: 'GLOBAL' }; });
  jest.spyOn(require('../numbering/order-number.db'), 'resolveOrderStoreId').mockResolvedValue(null);
  const st = (n: number) => rows.find((r) => r.rowNumber === n + 1).status;
  const errs = (n: number) => rows.find((r) => r.rowNumber === n + 1).errors;
  return { svc, rows, batch, tx: rawTx, touched, created, events, orders, audit, sideEffects, st, errs };
}
const importedAudits = (h: any) => h.audit.record.mock.calls.filter((c: any[]) => c[0].action === 'order.imported');

// ---------------------------------------------------------------------------------------------------------------------
describe('11DK import creates PENDING / UNPAID orders that carry exactly the imported figures', () => {
  it('writes status PENDING and paymentStatus UNPAID whatever the external status / payment words say', async () => {
    const h = world([row(1, { externalStatus: 'Delivered', externalPaymentStatus: 'Paid' }), row(2, { externalStatus: 'Cancelled', externalPaymentStatus: 'Refunded' })]);
    await h.svc.confirm('b1', 'u1');
    expect(h.created).toHaveLength(2);
    for (const d of h.created) {
      expect(d.status).toBe('PENDING');
      expect(d.paymentStatus).toBe('UNPAID');
      expect(d.platformFee).toBe(0);
      // no coupon, payment method, delivery-zone or other checkout snapshot is invented for an imported order
      for (const k of ['couponId', 'paymentMethod', 'deliveryZoneId', 'couponCodeSnapshot']) expect(d[k] === undefined || d[k] === null).toBe(true);
    }
    expect(h.created[0].externalStatus).toBe('Delivered'); // kept as text for audit only
    expect(h.created[0].externalPaymentStatus).toBe('Paid');
    expect(h.events[0]).toMatchObject({ type: 'IMPORTED', toStatus: 'PENDING', toPaymentStatus: 'UNPAID' });
    expect(h.events[0].metadata).toMatchObject({ stock: 'NEUTRAL_IMPORTED' });
  });

  it('stores subtotal, discount, delivery charge and total exactly as imported (total = subtotal - discount + delivery)', async () => {
    const h = world([row(1, { lines: [{ sku: 'S1', quantity: 2, unitPrice: 450 }, { sku: 'S2', quantity: 1, unitPrice: 300 }], subtotal: 1200, discountAmount: 100, deliveryCharge: 60, total: 1160 })]);
    await h.svc.confirm('b1', 'u1');
    const d = h.created[0];
    expect([d.subtotal, d.discountAmount, d.deliveryCharge, d.total]).toEqual([1200, 100, 60, 1160]);
    expect(d.subtotal - d.discountAmount + d.deliveryCharge + d.platformFee).toBe(d.total);
  });

  it('preserves every line quantity and unit price; the line totals add up to the subtotal even with float-trap prices', async () => {
    // 3 x 1.15 = 3.4499999999999997 and 0.1 + 0.2 = 0.30000000000000004 in binary floating point
    const lines = [{ sku: 'S1', quantity: 3, unitPrice: 1.15 }, { sku: 'S2', quantity: 7, unitPrice: 33.33 }];
    const h = world([row(1, { lines, subtotal: 236.76, total: 236.76 })]);
    await h.svc.confirm('b1', 'u1');
    const items = h.created[0].items.create;
    expect(items.map((i: any) => [i.skuSnapshot, i.quantity, i.unitPrice])).toEqual([['S1', 3, 1.15], ['S2', 7, 33.33]]);
    expect(items.map((i: any) => i.lineTotal)).toEqual([3.45, 233.31]);
    expect(Math.round(items.reduce((s: number, i: any) => s + i.lineTotal * 100, 0))).toBe(Math.round(h.created[0].subtotal * 100));
    expect(items.map((i: any) => [i.productVariationId, i.productId])).toEqual([['v1', 'p1'], ['v2', 'p2']]);
  });
});

describe('11DK import and retry never move stock or touch coupons / payments / e-mail', () => {
  it('confirm: no inventory, ledger, coupon, payment or raw SQL access at all (strict transaction)', async () => {
    const h = world([row(1), row(2), row(3)]);
    await h.svc.confirm('b1', 'u1');
    expect(h.created).toHaveLength(3);
    expect(h.touched).toEqual([]);
    expect(h.sideEffects.raw).not.toHaveBeenCalled();
    expect(h.rows.every((r) => r.status === 'IMPORTED')).toBe(true);
  });

  it('retry of FAILED rows: the retried orders touch no stock either, and carry the same PENDING / UNPAID state', async () => {
    const h = world([row(1, {}, 'FAILED'), row(2, {}, 'FAILED')], { batchStatus: 'COMPLETED_WITH_ERRORS' });
    h.batch.completedAt = new Date();
    await h.svc.retryFailed('b1', 'u1');
    expect(h.created).toHaveLength(2);
    expect(h.touched).toEqual([]);
    expect(h.sideEffects.raw).not.toHaveBeenCalled();
    expect(h.created.every((d: any) => d.status === 'PENDING' && d.paymentStatus === 'UNPAID')).toBe(true);
  });

  it('a row that fails and is later retried leaves no stock trace from the failed attempt (the whole row transaction rolls back)', async () => {
    const h = world([row(1)], { failCreateFor: new Set(['EXT-1']) });
    await h.svc.confirm('b1', 'u1');
    expect(h.st(1)).toBe('FAILED');
    expect(h.touched).toEqual([]);
    expect(h.events).toHaveLength(0);
    expect(h.created).toHaveLength(0);
  });

  it('the import service source has no inventory / stock-ledger / coupon / payment write (guards a future edit)', () => {
    const src = readFileSync(join(__dirname, 'order-import.service.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const forbidden of [/\.inventory\./, /\.stockLedger\./, /\.coupon\./, /\.payment\./, /\bstockMovement/i]) expect(src).not.toMatch(forbidden);
  });
});

describe('11DK retry cannot duplicate orders or their side effects', () => {
  it('fail, retry, retry again: exactly ONE order, ONE history event and ONE order.imported audit entry for the row', async () => {
    const failing = new Set(['EXT-1']);
    const h = world([row(1)], { failCreateFor: failing });
    await h.svc.confirm('b1', 'u1');
    expect(h.st(1)).toBe('FAILED');
    expect(h.batch.status).toBe('COMPLETED_WITH_ERRORS');

    failing.clear(); // the transient problem is gone
    await h.svc.retryFailed('b1', 'u1');
    expect(h.st(1)).toBe('IMPORTED');
    expect(h.created).toHaveLength(1);

    await expect(h.svc.retryFailed('b1', 'u1')).rejects.toBeInstanceOf(ConflictException); // nothing left to retry
    expect(h.created).toHaveLength(1);
    expect(h.events).toHaveLength(1);
    expect(importedAudits(h)).toHaveLength(1);
    expect(h.touched).toEqual([]);
  });

  it('a row whose (source, external id) already has an order becomes DUPLICATE on retry: no second order, no event, no audit entry', async () => {
    const h = world([row(1, {}, 'FAILED')], { batchStatus: 'COMPLETED_WITH_ERRORS', existingOrders: new Set(['EXT-1']) });
    h.batch.completedAt = new Date();
    await h.svc.retryFailed('b1', 'u1');
    expect(h.created).toHaveLength(0);
    expect(h.events).toHaveLength(0);
    expect(importedAudits(h)).toHaveLength(0);
    expect(h.st(1)).toBe('DUPLICATE');
  });

  it('an IMPORTED row is never picked up by retry or by a second confirm', async () => {
    const h = world([row(1, {}, 'IMPORTED'), row(2, {}, 'FAILED')], { batchStatus: 'COMPLETED_WITH_ERRORS' });
    h.batch.completedAt = new Date();
    await h.svc.retryFailed('b1', 'u1');
    expect(h.created.map((d: any) => d.externalOrderId)).toEqual(['EXT-2']);
    expect(h.tx.orderImportRow.updateMany.mock.calls.every((c: any[]) => c[0].where.id !== 'r1')).toBe(true);
    await expect(h.svc.confirm('b1', 'u1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.created).toHaveLength(1);
  });

  it('confirm run twice over the same batch creates each order once', async () => {
    const h = world([row(1), row(2)]);
    await h.svc.confirm('b1', 'u1');
    await expect(h.svc.confirm('b1', 'u1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.created).toHaveLength(2);
    expect(h.events).toHaveLength(2);
  });
});

describe('11DK inconsistent or invalid financial values are rejected at the order write, never stored', () => {
  const bad: [string, any][] = [
    ['total does not equal subtotal - discount + delivery', { total: 250 }],
    ['subtotal does not equal the sum of the lines', { subtotal: 190, total: 190 }],
    ['discount greater than the subtotal', { discountAmount: 500, total: 0 }],
    ['negative delivery charge', { deliveryCharge: -10, total: 190 }],
    ['missing total (would have been stored as 0)', { total: undefined }],
    ['NaN subtotal (would have been stored as 0)', { subtotal: NaN, total: 200 }],
    ['unit price with 3 decimals', { lines: [{ sku: 'S1', quantity: 2, unitPrice: 100.005 }], subtotal: 200.01, total: 200.01 }],
    ['fractional quantity', { lines: [{ sku: 'S1', quantity: 1.5, unitPrice: 100 }], subtotal: 150, total: 150 }],
    ['zero quantity', { lines: [{ sku: 'S1', quantity: 0, unitPrice: 100 }], subtotal: 0, total: 0 }],
    ['total larger than DECIMAL(12,2) can hold', { lines: [{ sku: 'S1', quantity: 1, unitPrice: 99999999999 }], subtotal: 99999999999, total: 99999999999 }],
    ['no item lines', { lines: [], subtotal: 0, total: 0 }],
  ];
  it.each(bad)('%s -> row INVALID, no order, no history event, no audit entry, no stock access', async (_label, over) => {
    const h = world([row(1, over)]);
    await h.svc.confirm('b1', 'u1');
    expect(h.created).toHaveLength(0);
    expect(h.events).toHaveLength(0);
    expect(importedAudits(h)).toHaveLength(0);
    expect(h.touched).toEqual([]);
    expect(h.st(1)).toBe('INVALID');
    const msg = JSON.stringify(h.errs(1));
    expect(msg.length).toBeGreaterThan(2);
    expect(msg).not.toContain('Rahim Secret'); // safe message: no customer data
    expect(msg).not.toContain('01712345678');
  });

  it('one bad row does not stop the good rows around it; the batch counters follow the rows', async () => {
    const h = world([row(1), row(2, { total: 999 }), row(3)]);
    const res: any = await h.svc.confirm('b1', 'u1');
    expect(h.created.map((d: any) => d.externalOrderId)).toEqual(['EXT-1', 'EXT-3']);
    expect([h.st(1), h.st(2), h.st(3)]).toEqual(['IMPORTED', 'INVALID', 'IMPORTED']);
    expect(res.processedThisCall).toBe(3);
    expect(h.batch).toMatchObject({ importedRows: 2, invalidRows: 1, failedRows: 0, status: 'COMPLETED' });
  });

  it('an invalid row is not retried forever: it leaves the FAILED / VALID set, so retry has nothing to do for it', async () => {
    const h = world([row(1, { total: 999 }, 'FAILED')], { batchStatus: 'COMPLETED_WITH_ERRORS' });
    h.batch.completedAt = new Date();
    await h.svc.retryFailed('b1', 'u1');
    expect(h.st(1)).toBe('INVALID');
    expect(h.created).toHaveLength(0);
    await expect(h.svc.retryFailed('b1', 'u1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('inconsistent stored figures are caught even when the retained raw row still looks valid to the adapter', async () => {
    const goodRaw = { external_order_id: 'EXT-1', customer_name: 'A B', customer_phone: '01712345678', shipping_address: 'Somewhere 12', items: 'S1*2*100', subtotal: '200', total: '200' };
    const h = world([row(1, { total: 999 }, 'VALID', goodRaw)]);
    await h.svc.confirm('b1', 'u1');
    expect(h.created).toHaveLength(0);
    expect(h.st(1)).toBe('INVALID');
  });

  it('a consistent row with a retained, valid raw row still imports (the extra check never rejects good data)', async () => {
    const goodRaw = { external_order_id: 'EXT-1', customer_name: 'A B', customer_phone: '01712345678', shipping_address: 'Somewhere 12', items: 'S1*2*100', subtotal: '200', total: '200' };
    const h = world([row(1, {}, 'VALID', goodRaw)]);
    await h.svc.confirm('b1', 'u1');
    expect(h.created).toHaveLength(1);
  });
});
