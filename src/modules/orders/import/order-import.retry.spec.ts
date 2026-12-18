/* eslint-disable @typescript-eslint/no-explicit-any */
import { ConflictException } from '@nestjs/common';
import { OrderImportService, IMPORT_ROWS_PER_CALL } from './order-import.service';

// PHASE 11DJ - regression tests for the failed-row RETRY flow: selection, the 200-row limit (no starvation), repeated
// retries, IMPORTED rows never re-imported, partial success, counters.
// These run against a small IN-MEMORY FAKE of the batch / row tables (filters, ordering, attempts, rollback of a failed
// row transaction). It is a model of the queries the service issues, NOT PostgreSQL: it does not prove real locking,
// the UNIQUE index or concurrent requests.

const norm = (n: number) => ({
  externalOrderId: `EXT-${n}`, customerName: 'A', customerPhone: '01712345678', customerEmail: null, shippingAddress: 'Somewhere 12',
  lines: [{ sku: 'S1', quantity: 1, unitPrice: 100 }], subtotal: 100, discountAmount: 0, deliveryCharge: 0, total: 100,
  externalStatus: 'x', externalPaymentStatus: 'y', orderedAt: null,
});

type Seed = { n: number; status: string; attempts?: number };
function world(seed: Seed[], bad: number[], batchStatus = 'COMPLETED_WITH_ERRORS') {
  const rows: any[] = seed.map((s) => ({ id: `r${s.n}`, rowNumber: s.n, status: s.status, attempts: s.attempts ?? (s.status === 'FAILED' ? 1 : 0), raw: {}, normalized: norm(s.n), orderId: null, errors: null }));
  const batch: any = { id: 'b1', source: 'Shop X', adapter: 'generic-v1', status: batchStatus, validRows: 0, lockedAt: null, createdAt: new Date(), updatedAt: new Date(), completedAt: new Date() };
  const badSet = new Set(bad);
  const attemptLog: number[] = []; // row numbers in the order an order creation was attempted
  const orders = new Map<string, number>(); // externalOrderId -> number of orders created
  const events: string[] = [];
  const cmp = (a: any, b: any, ob: any[]) => { for (const o of ob) { const [k, d] = Object.entries(o)[0] as [string, string]; if (a[k] !== b[k]) return (a[k] < b[k] ? -1 : 1) * (d === 'asc' ? 1 : -1); } return 0; };
  const tx: any = {
    orderImportRow: {
      updateMany: jest.fn(async (a: any) => { const r = rows.find((x) => x.id === a.where.id); if (!r || !a.where.status.in.includes(r.status)) return { count: 0 }; r.attempts += a.data.attempts.increment; return { count: 1 }; }),
      update: jest.fn(async (a: any) => { Object.assign(rows.find((x) => x.id === a.where.id), { status: a.data.status, orderId: a.data.orderId }); }),
    },
    order: {
      findFirst: jest.fn(async (a: any) => (orders.get(a.where.externalOrderId) ? { orderNumber: 'BK-1' } : null)),
      create: jest.fn(async (a: any) => {
        const n = Number(String(a.data.externalOrderId).slice(4)); attemptLog.push(n);
        if (badSet.has(n)) throw new Error('boom');
        orders.set(a.data.externalOrderId, (orders.get(a.data.externalOrderId) ?? 0) + 1);
        return { id: `o${n}` };
      }),
    },
    orderEvent: { create: jest.fn(async (a: any) => { events.push(a.data.dedupeKey); return { id: 'e' }; }) },
    productVariation: { findMany: jest.fn(async () => [{ id: 'v1', sku: 'S1', productId: 'p1', product: { id: 'p1', name: 'P' } }]) },
    $queryRaw: jest.fn(async () => []), $executeRaw: jest.fn(),
  };
  const prisma: any = {
    orderImportBatch: {
      updateMany: jest.fn(async (a: any) => {
        if (a.data.status === 'PROCESSING' && a.where.AND) { // claim
          const allowed = a.where.AND[0].OR.map((g: any) => g.status);
          if (!allowed.includes(batch.status) || batch.lockedAt) return { count: 0 };
          Object.assign(batch, { status: 'PROCESSING', lockedAt: a.data.lockedAt }); return { count: 1 };
        }
        if (a.where.lockedAt instanceof Date) { // heartbeat or settle: only the current lease owner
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
    // a failed row transaction rolls back everything it wrote (here: the attempts increment of the claim)
    $transaction: jest.fn(async (fn: any) => { const snap = JSON.stringify(rows); try { return await fn(tx); } catch (e) { JSON.parse(snap).forEach((s: any, i: number) => Object.assign(rows[i], s)); throw e; } }),
  };
  const svc = new OrderImportService(prisma, { userHasPermission: jest.fn(async () => true) } as any, { record: jest.fn() } as any);
  jest.spyOn(require('../numbering/order-number.db'), 'allocateOrderNumber').mockResolvedValue({ orderNumber: 'BK-000005', source: 'GENERATED', externalOrderNumber: null, scope: 'GLOBAL' });
  jest.spyOn(require('../numbering/order-number.db'), 'resolveOrderStoreId').mockResolvedValue(null);
  const att = (n: number) => rows.find((r) => r.rowNumber === n).attempts;
  const st = (n: number) => rows.find((r) => r.rowNumber === n).status;
  return { svc, rows, batch, prisma, attemptLog, orders, events, att, st };
}
const failedSeed = (from: number, to: number): Seed[] => Array.from({ length: to - from + 1 }, (_, i) => ({ n: from + i, status: 'FAILED' }));

describe('retry: the 200-row limit does not starve later FAILED rows (11DJ)', () => {
  it('300 FAILED rows that keep failing: the second retry reaches rows 201-300 first, and nothing is attempted twice in one call', async () => {
    const h = world(failedSeed(1, 300), Array.from({ length: 300 }, (_, i) => i + 1));
    const r1: any = await h.svc.retryFailed('b1', 'u1');
    expect(r1.processedThisCall).toBe(IMPORT_ROWS_PER_CALL);
    expect(new Set(h.attemptLog).size).toBe(200); // 200 distinct rows, none twice
    h.attemptLog.length = 0;
    const r2: any = await h.svc.retryFailed('b1', 'u1');
    expect(r2.processedThisCall).toBe(IMPORT_ROWS_PER_CALL);
    expect(new Set(h.attemptLog).size).toBe(200);
    for (let n = 201; n <= 300; n++) expect(h.att(n)).toBe(2); // the starved rows were tried in call 2
    for (let n = 1; n <= 100; n++) expect(h.att(n)).toBe(3); // and the rest rotates in behind them
    for (let n = 101; n <= 200; n++) expect(h.att(n)).toBe(2);
  });

  it('250 FAILED rows: the first 200 keep failing, the last 50 would succeed: they are imported by the second retry (they never were before)', async () => {
    const h = world(failedSeed(1, 250), Array.from({ length: 200 }, (_, i) => i + 1));
    await h.svc.retryFailed('b1', 'u1');
    expect(h.orders.size).toBe(0);
    const r2: any = await h.svc.retryFailed('b1', 'u1');
    expect(h.orders.size).toBe(50);
    for (let n = 201; n <= 250; n++) expect(h.st(n)).toBe('IMPORTED');
    expect(r2.batch).toMatchObject({ importedRows: 50, failedRows: 200, status: 'COMPLETED_WITH_ERRORS', validRows: 0 });
  });
});

describe('retry: selection and ordering stay safe (11DJ)', () => {
  it('never-tried VALID rows are attempted before FAILED rows, in file order; failed rows then follow least-attempted first', async () => {
    const h = world([...failedSeed(1, 3), { n: 5, status: 'FAILED', attempts: 4 }, ...[10, 11, 12].map((n) => ({ n, status: 'VALID' }))], [1, 2, 3, 5], 'PROCESSING');
    await h.svc.retryFailed('b1', 'u1');
    expect(h.attemptLog).toEqual([10, 11, 12, 1, 2, 3, 5]);
  });

  it('only VALID and FAILED rows are ever selected: INVALID, DUPLICATE and IMPORTED rows are left alone', async () => {
    const h = world([{ n: 1, status: 'IMPORTED' }, { n: 2, status: 'INVALID' }, { n: 3, status: 'DUPLICATE' }, { n: 4, status: 'FAILED' }], []);
    await h.svc.retryFailed('b1', 'u1');
    expect(h.attemptLog).toEqual([4]);
    expect(h.orders.size).toBe(1);
  });

  it('CONFIRM keeps its file-order rowNumber cursor (unchanged)', async () => {
    const h = world([1, 2, 3].map((n) => ({ n, status: 'VALID' })), [], 'PREVIEWED');
    h.batch.validRows = 3;
    await h.svc.confirm('b1', 'u1');
    const first = h.prisma.orderImportRow.findMany.mock.calls[0][0];
    expect(first.where.rowNumber).toEqual({ gt: 0 });
    expect(first.orderBy).toEqual({ rowNumber: 'asc' });
    expect(h.attemptLog).toEqual([1, 2, 3]);
  });
});

describe('retry: idempotency, partial success and counters (11DJ)', () => {
  it('retry after partial success imports each good row exactly once across repeated retries, with one history event per order', async () => {
    const h = world(failedSeed(1, 6), [2, 5]);
    await h.svc.retryFailed('b1', 'u1');
    expect([...h.orders.values()].every((c) => c === 1)).toBe(true);
    expect(h.orders.size).toBe(4);
    const second: any = await h.svc.retryFailed('b1', 'u1'); // rows 2 and 5 still fail; the 4 imported rows are not touched
    expect([...h.orders.values()].every((c) => c === 1)).toBe(true);
    expect(h.attemptLog.filter((n) => [1, 3, 4, 6].includes(n))).toHaveLength(4); // each good row attempted once in total
    expect(new Set(h.events).size).toBe(h.events.length);
    expect(h.events).toHaveLength(4);
    expect(second.batch).toMatchObject({ importedRows: 4, failedRows: 2, status: 'COMPLETED_WITH_ERRORS' });
  });

  it('when the last failed row finally imports the batch becomes COMPLETED with failedRows 0 and a completedAt', async () => {
    const h = world(failedSeed(1, 3), []);
    const r: any = await h.svc.retryFailed('b1', 'u1');
    expect(r.batch).toMatchObject({ status: 'COMPLETED', importedRows: 3, failedRows: 0, lockedAt: null });
    expect(r.hasMore).toBe(false);
  });

  it('retry of a COMPLETED batch is a Conflict and attempts nothing', async () => {
    const h = world([{ n: 1, status: 'IMPORTED' }], [], 'COMPLETED');
    await expect(h.svc.retryFailed('b1', 'u1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.attemptLog).toHaveLength(0);
  });

  it('a second retry while the batch is locked by a live lease is refused and attempts nothing', async () => {
    const h = world(failedSeed(1, 2), []);
    h.batch.status = 'PROCESSING'; h.batch.lockedAt = new Date();
    await expect(h.svc.retryFailed('b1', 'u1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.attemptLog).toHaveLength(0);
  });
});
