import { ForbiddenException } from '@nestjs/common';
import { OrderStatus } from '@prisma/client';
import { OrdersService } from './orders.service';

// This is the most complex of the correction-pass tests (updateStatus()'s
// reopen path touches order/inventory/stockLedger/invoice inside a single
// $transaction callback, plus a post-transaction cache invalidation), so
// the transaction client and Prisma calls below are mocked call-by-call to
// mirror the exact sequence in orders.service.ts's DESTOCK_ON_REVERSAL
// branch. See the final report for the honest caveat: this one could not
// be executed in this sandbox (no Postgres/network/node_modules), so a
// subtle mismatch between this mock sequence and the real implementation
// would not have been caught by actually running it.
function buildTxMock() {
  return {
    order: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        id: 'order-1',
        orderNumber: 'ORD-1',
        status: OrderStatus.PROCESSING,
        items: [{ productVariationId: 'var-1', quantity: 3, productNameSnapshot: 'Test product' }],
      }),
    },
    inventory: {
      findUnique: jest.fn().mockResolvedValue({ id: 'inv-1', quantity: 10 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'inv-1' }),
    },
    // 11EC-F: reopen is ledger-aware. The order previously deducted 3 and the failed-delivery restore returned 3, so it
    // currently holds 0 and the reopen must deduct the full 3 again.
    stockLedger: {
      create: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([
        { type: 'OUT', quantity: -3 },
        { type: 'RETURN', quantity: 3 },
      ]),
    },
    orderEvent: { create: jest.fn().mockResolvedValue({ id: 'ev-1' }), count: jest.fn().mockResolvedValue(0) },
    invoice: { findUnique: jest.fn().mockResolvedValue({ id: 'inv-1' }), create: jest.fn() },
  };
}

function buildOrdersService(overrides?: { canForceProcess?: boolean }) {
  const failedDeliveryOrder = {
    id: 'order-1',
    orderNumber: 'ORD-1',
    status: OrderStatus.FAILED_DELIVERY,
    items: [{ productVariationId: 'var-1', quantity: 3, productNameSnapshot: 'Test product' }],
  };

  const txMock = buildTxMock();

  const prisma = {
    order: { findFirst: jest.fn().mockResolvedValue(failedDeliveryOrder) },
    productVariation: {
      findMany: jest.fn().mockResolvedValue([
        { product: { id: 'prod-1', slug: 'test-product' } },
      ]),
    },
    $transaction: jest.fn().mockImplementation((cb: any) => cb(txMock)),
  } as any;

  const redis = { del: jest.fn().mockResolvedValue(undefined) } as any;
  const customerCoupons = {} as any;
  const emailQueue = { add: jest.fn() } as any;
  emailQueue.enqueue = jest.fn(async (_q: string, name: string, payload: unknown) => { emailQueue.add(name, payload); return 'job-1'; });
  const permissions = {
    userHasPermission: jest.fn().mockResolvedValue(overrides?.canForceProcess ?? false),
  } as any;
  const productLive = { publish: jest.fn() } as any;

  const service = new OrdersService(
    prisma,
    redis,
    customerCoupons,
    emailQueue,
    permissions,
    productLive,
    { record: jest.fn() } as any,
  );
  return { service, prisma, txMock, permissions, redis, productLive };
}

describe('OrdersService.updateStatus — orders.force_process enforcement', () => {
  // "user without orders.force_process cannot reopen a terminal order"
  // (correction pass, item 5 — exercising the RBAC-foundation-phase
  // section-7 enforcement)
  it('rejects FAILED_DELIVERY -> PROCESSING for a user without orders.force_process, before touching the database', async () => {
    const { service, prisma, permissions } = buildOrdersService({ canForceProcess: false });

    await expect(
      service.updateStatus('order-1', OrderStatus.PROCESSING, 'staff-without-permission'),
    ).rejects.toThrow(ForbiddenException);

    expect(permissions.userHasPermission).toHaveBeenCalledWith(
      'staff-without-permission',
      'orders.force_process',
    );
    // The whole point of checking permission before the transaction: no
    // write is even attempted.
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  // "user with orders.force_process can perform the allowed reopen"
  it('allows FAILED_DELIVERY -> PROCESSING for a user with orders.force_process', async () => {
    const { service, prisma, txMock, permissions } = buildOrdersService({ canForceProcess: true });

    const result = await service.updateStatus(
      'order-1',
      OrderStatus.PROCESSING,
      'staff-with-permission',
    );

    expect(permissions.userHasPermission).toHaveBeenCalledWith(
      'staff-with-permission',
      'orders.force_process',
    );
    expect(prisma.$transaction).toHaveBeenCalled();
    // The compare-and-swap status transition actually ran.
    // (11CC/11EI: the swap also requires a live row - deletedAt null - and clears the failed-delivery receipt fields.)
    expect(txMock.order.updateMany).toHaveBeenCalledWith({
      where: { id: 'order-1', status: OrderStatus.FAILED_DELIVERY, deletedAt: null },
      data: expect.objectContaining({ status: OrderStatus.PROCESSING, failedDeliveryStatus: null }),
    });
    // Full-quantity stock re-deduction happened (not a silent partial one).
    expect(txMock.inventory.updateMany).toHaveBeenCalledWith({
      where: { id: 'inv-1', quantity: { gte: 3 } },
      data: { quantity: { decrement: 3 } },
    });
    expect(result.status).toBe(OrderStatus.PROCESSING);
  });

  // Trusted internal/system callers (e.g. a future courier webhook) that
  // call this service method directly without an actorId at all must not
  // be blocked by this permission check (section 8) — documented here as a
  // regression guard on that specific carve-out, not a new behavior.
  it('does not require orders.force_process when no actorId is supplied at all (trusted system call path)', async () => {
    const { service, prisma, permissions } = buildOrdersService({ canForceProcess: false });

    await expect(
      service.updateStatus('order-1', OrderStatus.PROCESSING),
    ).resolves.toBeDefined();

    expect(permissions.userHasPermission).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  // LIVE STOCK (Prompt 3.5): a committed stock change clears the product's
  // caches and publishes exactly ONE live event for the affected product…
  it('publishes one live update per affected product after the stock transaction commits', async () => {
    const { service, redis, productLive } = buildOrdersService({ canForceProcess: true });

    await service.updateStatus('order-1', OrderStatus.PROCESSING, 'staff-with-permission');

    expect(redis.del).toHaveBeenCalledWith('product:public:prod-1');
    expect(productLive.publish).toHaveBeenCalledTimes(1);
    expect(productLive.publish).toHaveBeenCalledWith('prod-1');
  });

  // …and a rolled-back transaction never publishes a success event.
  it('does not publish a live update (or touch caches) when the transaction rolls back', async () => {
    const { service, prisma, redis, productLive } = buildOrdersService({ canForceProcess: true });
    prisma.$transaction.mockRejectedValueOnce(new Error('rolled back'));

    await expect(
      service.updateStatus('order-1', OrderStatus.PROCESSING, 'staff-with-permission'),
    ).rejects.toThrow('rolled back');

    expect(productLive.publish).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
  });

  // The order is already committed: a cache/Redis failure must not fail it.
  it('still succeeds (and still publishes) when cache invalidation fails after commit', async () => {
    const { service, redis, productLive } = buildOrdersService({ canForceProcess: true });
    redis.del.mockRejectedValue(new Error('redis down'));

    await expect(
      service.updateStatus('order-1', OrderStatus.PROCESSING, 'staff-with-permission'),
    ).resolves.toBeDefined();
    expect(productLive.publish).toHaveBeenCalledWith('prod-1');
  });
});

// DELETING ORDERS (Prompt 3.6). Written to mirror remove() call-by-call; like the
// rest of this file it has NOT been executed in the sandbox.
describe('OrdersService.remove', () => {
  function build(status: OrderStatus, deleted = 1) {
    const { service, prisma, productLive, redis } = buildOrdersService();
    prisma.order.findFirst.mockResolvedValue({
      id: 'order-1',
      orderNumber: 'ORD-1',
      status,
      items: [{ productVariationId: 'var-1', quantity: 3 }],
    });
    // 11CC: delete is a SOFT delete — a status/deletedAt-guarded updateMany inside one transaction, never a row delete.
    const txOrder = { updateMany: jest.fn().mockResolvedValue({ count: deleted }) };
    const txMock: any = { order: txOrder, orderEvent: { create: jest.fn().mockResolvedValue({ id: 'ev-d' }) } };
    prisma.order.deleteMany = jest.fn();
    prisma.order.delete = jest.fn();
    prisma.$transaction = jest.fn().mockImplementation((cb: any) => cb(txMock));
    return { service, prisma, productLive, redis, txOrder, txMock };
  }

  it('blocks deleting a PENDING order (its reserved stock was never returned) and touches nothing', async () => {
    const { service, prisma } = build(OrderStatus.PENDING);

    await expect(service.remove('order-1')).rejects.toThrow(/cancel the order first/i);

    expect(prisma.order.deleteMany).not.toHaveBeenCalled();
    expect(prisma.order.delete).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('soft-deletes a CANCELLED order (already restocked) with a guarded update, never a row delete, without stock writes', async () => {
    const { service, prisma, productLive, txOrder, txMock } = build(OrderStatus.CANCELLED);

    const result = await service.remove('order-1', 'admin-1', 'duplicate');

    expect(result.id).toBe('order-1');
    expect(prisma.order.deleteMany).not.toHaveBeenCalled();
    expect(prisma.order.delete).not.toHaveBeenCalled();
    expect(txOrder.updateMany).toHaveBeenCalledWith({
      where: { id: 'order-1', status: OrderStatus.CANCELLED, deletedAt: null },
      data: expect.objectContaining({ deletedById: 'admin-1', deleteReason: 'duplicate', deletedAt: expect.any(Date) }),
    });
    expect(txMock.orderEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({ type: 'DELETED', actorId: 'admin-1' }) });
    // no second restock path: deletion never moves stock or publishes live updates
    expect(txMock.inventory).toBeUndefined();
    expect(productLive.publish).not.toHaveBeenCalled();
  });

  it('refuses when the order was reopened between the read and the delete (0 rows deleted)', async () => {
    const { service } = build(OrderStatus.CANCELLED, 0);

    await expect(service.remove('order-1')).rejects.toThrow(/changed by another request/i);
  });

  it.each([
    OrderStatus.CONFIRMED,
    OrderStatus.PROCESSING,
    OrderStatus.SHIPPED,
    OrderStatus.COMPLETED,
    OrderStatus.RETURNED,
    OrderStatus.FAILED_DELIVERY,
    OrderStatus.REFUNDED,
  ])('still rejects deleting a %s order', async (status) => {
    const { service, prisma } = build(status);

    await expect(service.remove('order-1')).rejects.toThrow('Only cancelled orders can be deleted');
    expect(prisma.order.deleteMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
