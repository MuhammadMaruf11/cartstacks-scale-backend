/* eslint-disable @typescript-eslint/no-explicit-any */
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { OrderImportService } from './order-import.service';

// MOCKED-PRISMA UNIT TESTS. They prove the service's control flow (permission gate, lease claim, what it does and does
// NOT call). They do NOT prove real Postgres behaviour (unique index, row locks, transactions); that needs the
// integration run described in the delivery report.

function make(overrides: { allowed?: boolean; claimCount?: number } = {}) {
  const inventoryUpdate = jest.fn();
  const couponUpdate = jest.fn();
  const paymentCreate = jest.fn();
  const orderCreate = jest.fn().mockResolvedValue({ id: 'o1' });
  const rowUpdate = jest.fn();
  const eventCreate = jest.fn().mockResolvedValue({ id: 'ev1' });
  const tx: any = {
    orderEvent: { create: eventCreate },
    orderImportRow: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), update: rowUpdate },
    order: { findFirst: jest.fn().mockResolvedValue(null), create: orderCreate },
    productVariation: { findMany: jest.fn().mockResolvedValue([{ id: 'v1', sku: 'S1', productId: 'p1', product: { id: 'p1', name: 'P' } }]) },
    productStore: { findMany: jest.fn().mockResolvedValue([]) },
    inventory: { updateMany: inventoryUpdate, update: inventoryUpdate },
    stockLedger: { create: inventoryUpdate },
    coupon: { updateMany: couponUpdate },
    payment: { create: paymentCreate },
    orderNumberCounter: {},
    $queryRaw: jest.fn().mockResolvedValue([{ prefix: 'BK', separator: '-', padding: 6, nextValue: 5n }]),
    $executeRaw: jest.fn(),
  };
  const batch = { id: 'b1', source: 'Shop X', status: 'PROCESSING' };
  const prisma: any = {
    orderImportBatch: {
      updateMany: jest.fn().mockResolvedValue({ count: overrides.claimCount ?? 1 }),
      findUnique: jest.fn().mockResolvedValue({ status: 'PROCESSING' }),
      findUniqueOrThrow: jest.fn().mockResolvedValue(batch),
      update: jest.fn(),
    },
    orderImportRow: {
      findMany: jest.fn().mockResolvedValueOnce([]).mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0), // 11DH: scrubbed-payload pre-check
    },
    $transaction: jest.fn((fn: any) => fn(tx)),
  };
  const permissions: any = { userHasPermission: jest.fn().mockResolvedValue(overrides.allowed ?? true) };
  const audit: any = { record: jest.fn() };
  const svc = new OrderImportService(prisma, permissions, audit);
  return { svc, prisma, permissions, tx, spies: { inventoryUpdate, couponUpdate, paymentCreate, orderCreate, eventCreate } };
}

describe('OrderImportService (mocked)', () => {
  it('rejects every operation without orders.import, before touching the database', async () => {
    const { svc, prisma } = make({ allowed: false });
    await expect(svc.preview({ originalname: 'a.csv', buffer: Buffer.from('x') }, 'generic-v1', 'Shop X', 'u1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.confirm('b1', 'u1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.retryFailed('b1', 'u1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.listBatches(1, 10, 'u1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.orderImportBatch.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('a second concurrent confirm loses the lease claim and gets a conflict (no rows processed)', async () => {
    const { svc, prisma } = make({ claimCount: 0 });
    await expect(svc.confirm('b1', 'u1')).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.orderImportRow.findMany).not.toHaveBeenCalled();
  });

  it('confirm creates the order with source traceability and NEVER touches stock, coupons or payments', async () => {
    const { svc, prisma, tx, spies } = make();
    const normalized = {
      externalOrderId: 'EXT-1', customerName: 'A', customerPhone: '01712345678', customerEmail: null, shippingAddress: 'Somewhere 12',
      lines: [{ sku: 'S1', quantity: 2, unitPrice: 100 }], subtotal: 200, discountAmount: 0, deliveryCharge: 0, total: 200,
      externalStatus: 'delivered', externalPaymentStatus: 'paid', orderedAt: null,
    };
    prisma.orderImportRow.findMany = jest.fn()
      .mockResolvedValueOnce([{ id: 'r1', rowNumber: 2, status: 'VALID', normalized }])
      .mockResolvedValue([]);
    prisma.orderImportRow.groupBy = jest.fn().mockResolvedValue([{ status: 'IMPORTED', _count: { _all: 1 } }]);
    // order-number allocation uses raw SQL helpers inside the tx; stub the module-level allocator through the mock tx
    jest.spyOn(require('../numbering/order-number.db'), 'allocateOrderNumber').mockResolvedValue({ orderNumber: 'BK-000005', source: 'GENERATED', externalOrderNumber: null, scope: 'GLOBAL' });
    jest.spyOn(require('../numbering/order-number.db'), 'resolveOrderStoreId').mockResolvedValue(null);
    prisma.orderImportBatch.findUniqueOrThrow = jest.fn().mockResolvedValue({ id: 'b1', source: 'Shop X', status: 'COMPLETED', importedRows: 1 });
    await svc.confirm('b1', 'u1');
    expect(spies.orderCreate).toHaveBeenCalledTimes(1);
    const data = spies.orderCreate.mock.calls[0][0].data;
    expect(data).toMatchObject({ importSource: 'Shop X', externalOrderId: 'EXT-1', importBatchId: 'b1', importRowId: 'r1', status: 'PENDING', paymentStatus: 'UNPAID', total: 200 });
    // external payment/status words are stored as text only
    expect(data.externalPaymentStatus).toBe('paid');
    expect(spies.inventoryUpdate).not.toHaveBeenCalled();
    expect(spies.couponUpdate).not.toHaveBeenCalled();
    expect(spies.paymentCreate).not.toHaveBeenCalled();
    expect(tx.orderImportRow.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'IMPORTED', orderId: 'o1' }) }));
    // 11CB: the origin is recorded as ONE IMPORTED history event, keyed by the import row (a re-run cannot add a second)
    expect(spies.eventCreate).toHaveBeenCalledTimes(1);
    expect(spies.eventCreate.mock.calls[0][0].data).toMatchObject({
      orderId: 'o1', type: 'IMPORTED', actorType: 'IMPORT', actorId: 'u1', channel: 'CSV_IMPORT', dedupeKey: 'import:r1:created',
      metadata: { source: { via: 'IMPORT', runId: 'b1', name: 'Shop X' }, batchId: 'b1', rowId: 'r1', stock: 'NEUTRAL_IMPORTED' } // 11EI tags the run; the platform name is kept as source.name,
    });
  });
});
