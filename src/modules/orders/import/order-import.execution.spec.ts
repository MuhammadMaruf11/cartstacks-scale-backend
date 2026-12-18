/* eslint-disable @typescript-eslint/no-explicit-any */
import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { OrderImportService } from './order-import.service';

// PHASE 11DI - regression tests for confirm-import EXECUTION (row claim, rollback, duplicates, counters, lease release).
// MOCKED-PRISMA UNIT TESTS: they prove control flow and what is written. They do NOT prove real PostgreSQL behaviour
// (transaction rollback, the UNIQUE index, row locks, concurrent claims).

const normalized = (o: any = {}) => ({
  externalOrderId: 'EXT-1', customerName: 'A', customerPhone: '01712345678', customerEmail: null, shippingAddress: 'Somewhere 12',
  lines: [{ sku: 'S1', quantity: 2, unitPrice: 100 }], subtotal: 200, discountAmount: 0, deliveryCharge: 0, total: 200,
  externalStatus: 'delivered', externalPaymentStatus: 'paid', orderedAt: null, ...o,
});

function make(o: { rows?: any[]; claim?: number; groups?: any[]; createError?: any; findOrThrowError?: Error; dupe?: any; rowClaim?: number } = {}) {
  const spies = {
    orderCreate: jest.fn(async (_args: Prisma.OrderCreateArgs) => {
      if (o.createError) throw o.createError;
      return { id: 'o1' };
    }),
    rowUpdate: jest.fn(),
    eventCreate: jest.fn(async () => ({ id: 'e1' })),
    inventory: jest.fn(), coupon: jest.fn(), payment: jest.fn(), stockLedger: jest.fn(),
  };
  const tx: any = {
    orderImportRow: { updateMany: jest.fn(async () => ({ count: o.rowClaim ?? 1 })), update: spies.rowUpdate },
    order: { findFirst: jest.fn(async () => o.dupe ?? null), create: spies.orderCreate },
    orderEvent: { create: spies.eventCreate },
    productVariation: { findMany: jest.fn(async () => [{ id: 'v1', sku: 'S1', productId: 'p1', product: { id: 'p1', name: 'P' } }]) },
    inventory: { updateMany: spies.inventory, update: spies.inventory },
    coupon: { updateMany: spies.coupon },
    payment: { create: spies.payment },
    stockLedger: { create: spies.stockLedger },
    $queryRaw: jest.fn(async () => []), $executeRaw: jest.fn(),
  };
  let served = false;
  const batchUpdateMany = jest.fn(async (a: any) => (a.data?.lockedAt === null ? { count: 1 } : a.where?.lockedAt instanceof Date ? { count: 1 } : { count: o.claim ?? 1 }));
  const prisma: any = {
    orderImportBatch: {
      updateMany: batchUpdateMany,
      findUnique: jest.fn(async () => ({ status: 'COMPLETED', validRows: 0 })),
      findUniqueOrThrow: jest.fn(async () => {
        if (o.findOrThrowError) throw o.findOrThrowError;
        return { id: 'b1', source: 'Shop X', adapter: 'generic-v1', status: 'COMPLETED' };
      }),
    },
    orderImportRow: {
      findMany: jest.fn(async () => (served ? [] : ((served = true), o.rows ?? [{ id: 'r1', rowNumber: 2, status: 'VALID', raw: {}, normalized: normalized() }]))),
      count: jest.fn(async () => 0),
      groupBy: jest.fn(async () => o.groups ?? [{ status: 'IMPORTED', _count: { _all: 1 } }]),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn((fn: any) => fn(tx)),
  };
  const permissions: any = { userHasPermission: jest.fn(async () => true) };
  const audit: any = { record: jest.fn() };
  const svc = new OrderImportService(prisma, permissions, audit);
  jest.spyOn(require('../numbering/order-number.db'), 'allocateOrderNumber').mockResolvedValue({ orderNumber: 'BK-000005', source: 'GENERATED', externalOrderNumber: null, scope: 'GLOBAL' });
  jest.spyOn(require('../numbering/order-number.db'), 'resolveOrderStoreId').mockResolvedValue(null);
  return { svc, prisma, tx, spies, batchUpdateMany, audit };
}
const markCalls = (h: any, status: string) => h.prisma.orderImportRow.updateMany.mock.calls.map((c: any[]) => c[0]).filter((a: any) => a.data?.status === status);

describe('confirm execution: the in-transaction row claim matches the run mode (11DI)', () => {
  it('CONFIRM claims VALID rows only: a row that became FAILED after it was read cannot be imported by a confirm', async () => {
    const h = make();
    await h.svc.confirm('b1', 'u1');
    expect(h.tx.orderImportRow.updateMany.mock.calls[0][0].where.status).toEqual({ in: ['VALID'] });
  });

  it('RETRY still claims VALID and FAILED rows (retry behaviour is unchanged)', async () => {
    const h = make({ rows: [{ id: 'r1', rowNumber: 2, status: 'FAILED', raw: {}, normalized: normalized() }] });
    await h.svc.retryFailed('b1', 'u1');
    expect(h.tx.orderImportRow.updateMany.mock.calls[0][0].where.status).toEqual({ in: ['VALID', 'FAILED'] });
    expect(h.spies.orderCreate).toHaveBeenCalledTimes(1);
  });

  it('when the claim matches nothing (row already imported / invalid / FAILED under confirm) no order, no history event, no audit entry is written', async () => {
    const h = make({ rowClaim: 0 });
    await h.svc.confirm('b1', 'u1');
    expect(h.spies.orderCreate).not.toHaveBeenCalled();
    expect(h.spies.eventCreate).not.toHaveBeenCalled();
    expect(h.audit.record.mock.calls.some((c: any[]) => c[0].action === 'order.imported')).toBe(false);
  });
});

describe('confirm execution: lease is released even when the post-claim read fails (11DI)', () => {
  it('a failure reading the batch after the claim still settles / unlocks through the lease-guarded update, and the error surfaces', async () => {
    const h = make({ findOrThrowError: new Error('db blip') });
    await expect(h.svc.confirm('b1', 'u1')).rejects.toThrow('db blip');
    const settle = h.batchUpdateMany.mock.calls.map((c: any[]) => c[0]).find((a: any) => a.data?.lockedAt === null);
    expect(settle).toBeDefined();
    expect(settle.where.lockedAt instanceof Date).toBe(true);
    expect(h.spies.orderCreate).not.toHaveBeenCalled();
  });
});

describe('confirm execution: transaction boundaries, duplicates and partial failure', () => {
  it('a successful row writes order + row IMPORTED + ONE history event in the SAME transaction and nothing else', async () => {
    const h = make();
    await h.svc.confirm('b1', 'u1');
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.spies.orderCreate).toHaveBeenCalledTimes(1);
    expect(h.spies.rowUpdate.mock.calls[0][0].data).toMatchObject({ status: 'IMPORTED', orderId: 'o1' });
    expect(h.spies.eventCreate).toHaveBeenCalledTimes(1);
    const data = h.spies.orderCreate.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: 'PENDING', paymentStatus: 'UNPAID', importSource: 'Shop X', importBatchId: 'b1', importRowId: 'r1' });
    for (const k of ['inventory', 'coupon', 'payment', 'stockLedger'] as const) expect(h.spies[k]).not.toHaveBeenCalled();
  });

  it('the duplicate check runs inside the transaction BEFORE order creation; a hit creates nothing and marks the row DUPLICATE', async () => {
    const h = make({ dupe: { orderNumber: 'BK-000001' } });
    await h.svc.confirm('b1', 'u1');
    expect(h.tx.order.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { importSource: 'Shop X', externalOrderId: 'EXT-1' } }));
    expect(h.spies.orderCreate).not.toHaveBeenCalled();
    expect(h.spies.eventCreate).not.toHaveBeenCalled();
    expect(markCalls(h, 'DUPLICATE')).toHaveLength(1);
  });

  it('a concurrent insert that wins the UNIQUE (source, external id) index is a DUPLICATE row, not a FAILED one', async () => {
    const err = new (Prisma as any).PrismaClientKnownRequestError('x', { code: 'P2002', meta: { target: ['importSource', 'externalOrderId'] } });
    const h = make({ createError: err });
    await h.svc.confirm('b1', 'u1');
    expect(markCalls(h, 'DUPLICATE')).toHaveLength(1);
    expect(markCalls(h, 'FAILED')).toHaveLength(0);
    expect(h.spies.rowUpdate).not.toHaveBeenCalled(); // never reached IMPORTED
  });

  it('an unexpected database error rolls the row back (no IMPORTED, no event), marks ONLY this row FAILED with a safe message, and the run continues', async () => {
    const h = make({
      createError: new Error('connection to 10.0.0.5 lost while inserting customerPhone 01712345678'),
      rows: [{ id: 'r1', rowNumber: 2, status: 'VALID', raw: {}, normalized: normalized() }, { id: 'r2', rowNumber: 3, status: 'VALID', raw: {}, normalized: normalized({ externalOrderId: 'EXT-2' }) }],
    });
    const res: any = await h.svc.confirm('b1', 'u1');
    expect(res.processedThisCall).toBe(2); // the second row was still attempted
    expect(h.spies.rowUpdate).not.toHaveBeenCalled();
    expect(h.spies.eventCreate).not.toHaveBeenCalled();
    const failed = markCalls(h, 'FAILED');
    expect(failed).toHaveLength(2);
    expect(JSON.stringify(failed[0].data.errors)).toBe(JSON.stringify(['Unexpected error while importing this row']));
    expect(failed[0].where).toMatchObject({ status: { not: 'IMPORTED' } }); // never overwrites an imported row
  });
});

describe('confirm execution: idempotency and counters (11DI)', () => {
  it('repeating confirm on a settled batch is a Conflict and creates nothing', async () => {
    const h = make({ claim: 0 });
    await expect(h.svc.confirm('b1', 'u1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.prisma.orderImportRow.findMany).not.toHaveBeenCalled();
    expect(h.spies.orderCreate).not.toHaveBeenCalled();
  });

  it('counters are recounted from the rows (source of truth) and the status follows them', async () => {
    const h = make({ groups: [{ status: 'IMPORTED', _count: { _all: 7 } }, { status: 'FAILED', _count: { _all: 2 } }, { status: 'INVALID', _count: { _all: 1 } }, { status: 'DUPLICATE', _count: { _all: 3 } }] });
    await h.svc.confirm('b1', 'u1');
    const settle = h.batchUpdateMany.mock.calls.map((c: any[]) => c[0]).find((a: any) => a.data?.lockedAt === null);
    expect(settle.data).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', validRows: 0, invalidRows: 1, duplicateRows: 3, importedRows: 7, failedRows: 2, lockedAt: null });
    expect(settle.data.completedAt).toBeInstanceOf(Date);
  });

  it('rows still VALID keep the batch PROCESSING (hasMore) with no completedAt', async () => {
    const h = make({ groups: [{ status: 'IMPORTED', _count: { _all: 200 } }, { status: 'VALID', _count: { _all: 50 } }] });
    const res: any = await h.svc.confirm('b1', 'u1');
    const settle = h.batchUpdateMany.mock.calls.map((c: any[]) => c[0]).find((a: any) => a.data?.lockedAt === null);
    expect(settle.data).toMatchObject({ status: 'PROCESSING', validRows: 50, importedRows: 200, completedAt: null });
    expect(res).toBeDefined();
  });
});
