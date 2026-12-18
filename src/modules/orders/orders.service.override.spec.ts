/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { OrderStatus } from '@prisma/client';
import { OrdersService } from './orders.service';

/**
 * MINI PHASE 00G - OrdersService tests of the Super Admin "move to Processing" override.
 *
 * VERIFICATION KIND: Jest-style spec with call-by-call mocks. WRITTEN BUT NOT EXECUTED in the delivery environment (no
 * node_modules / Nest / Prisma / Postgres could be installed, so this file cannot even be imported there - the same limit the
 * existing force-process / items-edit specs carry). Run it with `npx jest orders.service.override` in a full checkout.
 * The pure rules it relies on ARE executed: order-processing-override.util.test.mjs. The wiring it checks is ALSO source-checked
 * (executed): order-processing-override.contract.test.mjs. The all-or-nothing stock behaviour is executed against an in-memory
 * inventory: order-stock-override-reopen.spec.ts. Real row locking / transactions need Postgres and are NOT proven by any of these.
 */

const OVERRIDE_EVENT = (createdAt = new Date('2026-12-01T10:00:00Z')) => ({
  type: 'STATUS_CHANGED',
  fromStatus: 'CANCELLED',
  toStatus: 'PROCESSING',
  metadata: { superAdminOverride: true, previousStatus: 'CANCELLED', newStatus: 'PROCESSING' },
  createdAt,
});
const NORMAL_EVENT = { type: 'STATUS_CHANGED', fromStatus: 'CONFIRMED', toStatus: 'PROCESSING', metadata: { stock: 'NONE' }, createdAt: new Date() };

function build(opts: {
  role?: string | null; // stored role of the actor (null = no such user)
  isActive?: boolean;
  order?: any;
  latestEvent?: any;
  stockLedger?: { type: string; quantity: number }[];
  inventoryQty?: number;
  updateManyCount?: number;
} = {}) {
  let issuedInvoice: any = null;
  const order = opts.order ?? { id: 'o1', orderNumber: 'ORD-1', status: OrderStatus.CANCELLED, deletedAt: null, items: [{ productVariationId: 'var-1', quantity: 3, productNameSnapshot: 'Helmet' }], payments: [] };
  const tx: any = {
    order: {
      updateMany: jest.fn().mockResolvedValue({ count: opts.updateManyCount ?? 1 }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ ...order, status: OrderStatus.PROCESSING }),
      findUnique: jest.fn().mockResolvedValue({ ...order, items: order.items ?? [] }),
    },
    inventory: {
      findUnique: jest.fn().mockResolvedValue({ id: 'inv-1', quantity: opts.inventoryQty ?? 10 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue({}),
    },
    stockLedger: {
      create: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue(null),
      // the order deducted 3 at checkout and the cancel/return/failed delivery put 3 back: it currently holds 0
      findMany: jest.fn().mockResolvedValue(opts.stockLedger ?? [{ type: 'OUT', quantity: -3 }, { type: 'RETURN', quantity: 3 }]),
    },
    orderEvent: { create: jest.fn().mockResolvedValue({ id: 'ev-1' }), count: jest.fn().mockResolvedValue(1), findFirst: jest.fn().mockResolvedValue(opts.latestEvent ?? null) },
    invoice: {
      findUnique: jest.fn().mockImplementation(async () => issuedInvoice),
      createMany: jest.fn().mockImplementation(async ({ data }: any) => {
        issuedInvoice = { id: 'invoice-1', ...data[0] };
        return { count: 1 };
      }),
    },
  };
  const prisma: any = {
    user: {
      findUnique: jest.fn().mockResolvedValue(opts.role === null ? null : { role: opts.role ?? 'SUPER_ADMIN', isActive: opts.isActive ?? true }),
    },
    order: { findUnique: jest.fn().mockResolvedValue({ status: order.status }), findFirst: jest.fn().mockResolvedValue(order) },
    orderEvent: { findFirst: jest.fn().mockResolvedValue(opts.latestEvent ?? null) },
    productVariation: { findMany: jest.fn().mockResolvedValue([{ product: { id: 'prod-1', slug: 'p' } }]) },
    $transaction: jest.fn().mockImplementation((cb: any) => cb(tx)),
  };
  // RBAC permissions are deliberately all-granted: the override must STILL be refused to a non-Super-Admin.
  const permissions: any = { userHasPermission: jest.fn().mockResolvedValue(true) };
  const auditLog: any = { record: jest.fn() };
  const jobs: any = { enqueue: jest.fn() };
  const svc = new OrdersService(prisma, { del: jest.fn() } as any, {} as any, jobs, permissions, { publish: jest.fn() } as any, auditLog);
  jest.spyOn(svc, 'findOne').mockResolvedValue(order);
  return { svc, prisma, tx, permissions, auditLog, order };
}

describe('OrdersService.isSuperAdminActor', () => {
  it('is true only for an ACTIVE user whose STORED role is SUPER_ADMIN', async () => {
    expect(await build({ role: 'SUPER_ADMIN' }).svc.isSuperAdminActor('u')).toBe(true);
    for (const role of ['ADMIN', 'STAFF', 'CUSTOMER']) expect(await build({ role }).svc.isSuperAdminActor('u')).toBe(false);
    expect(await build({ role: 'SUPER_ADMIN', isActive: false }).svc.isSuperAdminActor('u')).toBe(false);
    expect(await build({ role: null }).svc.isSuperAdminActor('u')).toBe(false);
    expect(await build().svc.isSuperAdminActor(undefined)).toBe(false);
  });
  it('is never granted by an RBAC permission such as orders.force_process', async () => {
    const { svc, permissions } = build({ role: 'ADMIN' });
    expect(await svc.isSuperAdminActor('u')).toBe(false);
    expect(permissions.userHasPermission).not.toHaveBeenCalled();
  });
});

describe('OrdersService.overrideToProcessing - unauthorized roles and direct API bypass', () => {
  it.each(['ADMIN', 'STAFF', 'CUSTOMER'])('%s is refused (403) and nothing is read or written, even with every RBAC permission', async (role) => {
    const { svc, prisma, tx, permissions } = build({ role });
    await expect(svc.overrideToProcessing('o1', 'actor')).rejects.toBeInstanceOf(ForbiddenException);
    expect(svc.findOne).not.toHaveBeenCalled(); // the order is not even read
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.order.updateMany).not.toHaveBeenCalled();
    expect(tx.orderEvent.create).not.toHaveBeenCalled();
    expect(permissions.userHasPermission).not.toHaveBeenCalled();
  });
  it('an unknown / deactivated user is refused', async () => {
    await expect(build({ role: null }).svc.overrideToProcessing('o1', 'ghost')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(build({ role: 'SUPER_ADMIN', isActive: false }).svc.overrideToProcessing('o1', 'gone')).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('bypass: updateStatus with superAdminOverride for a non-Super-Admin is refused before any write', async () => {
    const { svc, prisma } = build({ role: 'ADMIN' });
    await expect(svc.updateStatus('o1', OrderStatus.PROCESSING, 'actor', { superAdminOverride: true })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('bypass: updateStatus with superAdminOverride and NO actor (a "trusted system caller") is refused', async () => {
    const { svc, prisma } = build();
    await expect(svc.updateStatus('o1', OrderStatus.PROCESSING, undefined, { superAdminOverride: true })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('bypass: the override flag can only ever target PROCESSING (a Super Admin cannot use it for any other status)', async () => {
    for (const target of [OrderStatus.COMPLETED, OrderStatus.CANCELLED, OrderStatus.SHIPPED, OrderStatus.PENDING]) {
      const { svc, prisma } = build({ role: 'SUPER_ADMIN' });
      await expect(svc.updateStatus('o1', target, 'sa', { superAdminOverride: true })).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    }
  });
  it('the ordinary status path refuses reopening CANCELLED -> PENDING for a plain Admin without orders.force_process', async () => {
    const { svc, permissions, prisma } = build({ role: 'ADMIN' });
    permissions.userHasPermission.mockResolvedValue(false);
    await expect(svc.updateStatus('o1', OrderStatus.PENDING, 'admin')).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('OrdersService.overrideToProcessing - what a Super Admin gets', () => {
  it.each([OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.READY_TO_SHIP, OrderStatus.SHIPPED, OrderStatus.COMPLETED, OrderStatus.REFUNDED, OrderStatus.CANCELLED, OrderStatus.RETURNED, OrderStatus.FAILED_DELIVERY])(
    'moves %s -> PROCESSING and writes a STATUS_CHANGED event flagged superAdminOverride with the previous status',
    async (status) => {
      const { svc, tx, auditLog, permissions } = build({ order: { id: 'o1', orderNumber: 'ORD-1', status, deletedAt: null, items: [], payments: [] } });
      await svc.overrideToProcessing('o1', 'sa');
      expect(tx.order.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'o1', status, deletedAt: null }), data: expect.objectContaining({ status: OrderStatus.PROCESSING }) }));
      const ev = tx.orderEvent.create.mock.calls[0][0].data;
      expect(ev.type).toBe('STATUS_CHANGED');
      expect(ev.fromStatus).toBe(status);
      expect(ev.toStatus).toBe(OrderStatus.PROCESSING);
      expect(ev.note).toBe('Super Admin override to Processing');
      expect(ev.metadata).toMatchObject({ superAdminOverride: true, previousStatus: status, newStatus: 'PROCESSING' });
      // audit entry says it was the override
      expect(auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'order.status_change', after: expect.objectContaining({ superAdminOverride: true, status: 'PROCESSING' }) }));
      // the per-status permission and force_process checks are lifted for the override ONLY
      expect(permissions.userHasPermission).not.toHaveBeenCalled();
    },
  );
  it('an order that is Processing the ordinary way is refused (409) - the override only applies to another status', async () => {
    const { svc, prisma } = build({ order: { id: 'o1', orderNumber: 'ORD-1', status: OrderStatus.PROCESSING, deletedAt: null, items: [], payments: [] }, latestEvent: NORMAL_EVENT });
    await expect(svc.overrideToProcessing('o1', 'sa')).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('a deleted order is refused (409)', async () => {
    const { svc, prisma } = build({ order: { id: 'o1', orderNumber: 'ORD-1', status: OrderStatus.CANCELLED, deletedAt: new Date(), items: [], payments: [] } });
    await expect(svc.overrideToProcessing('o1', 'sa')).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('a repeated request on an already-unlocked order is a harmless no-op: no second event, no second stock move', async () => {
    const { svc, prisma, tx } = build({ order: { id: 'o1', orderNumber: 'ORD-1', status: OrderStatus.PROCESSING, deletedAt: null, items: [], payments: [] }, latestEvent: OVERRIDE_EVENT() });
    const out = await svc.overrideToProcessing('o1', 'sa');
    expect(out.status).toBe(OrderStatus.PROCESSING);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.orderEvent.create).not.toHaveBeenCalled();
    expect(tx.inventory.updateMany).not.toHaveBeenCalled();
  });
  it('concurrent requests: the loser of the compare-and-swap gets a 409 and writes NO event and moves NO stock', async () => {
    const { svc, tx, auditLog } = build({ updateManyCount: 0 });
    await expect(svc.overrideToProcessing('o1', 'sa')).rejects.toBeInstanceOf(ConflictException);
    expect(tx.orderEvent.create).not.toHaveBeenCalled();
    expect(tx.inventory.updateMany).not.toHaveBeenCalled();
    expect(tx.stockLedger.create).not.toHaveBeenCalled();
    expect(auditLog.record).not.toHaveBeenCalled();
  });
});

describe('OrdersService override - stock when reopening (no double deduction, no partial transition)', () => {
  it.each([OrderStatus.CANCELLED, OrderStatus.RETURNED, OrderStatus.FAILED_DELIVERY])('reopening from %s deducts the order units exactly once', async (status) => {
    const { svc, tx } = build({ order: { id: 'o1', orderNumber: 'ORD-1', status, deletedAt: null, items: [{ productVariationId: 'var-1', quantity: 3, productNameSnapshot: 'Helmet' }], payments: [] } });
    await svc.overrideToProcessing('o1', 'sa');
    expect(tx.inventory.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.inventory.updateMany.mock.calls[0][0].data).toEqual({ quantity: { decrement: 3 } });
    expect(tx.stockLedger.create).toHaveBeenCalledTimes(1);
    expect(tx.orderEvent.create.mock.calls[0][0].data.metadata).toMatchObject({ stock: 'DEDUCTED', units: 3 });
  });
  it.each([OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.READY_TO_SHIP, OrderStatus.SHIPPED, OrderStatus.COMPLETED, OrderStatus.REFUNDED])('reopening from %s (a status that already holds its stock) moves NO stock', async (status) => {
    const { svc, tx } = build({ order: { id: 'o1', orderNumber: 'ORD-1', status, deletedAt: null, items: [{ productVariationId: 'var-1', quantity: 3, productNameSnapshot: 'Helmet' }], payments: [] } });
    await svc.overrideToProcessing('o1', 'sa');
    expect(tx.inventory.updateMany).not.toHaveBeenCalled();
    expect(tx.stockLedger.create).not.toHaveBeenCalled();
  });
  it('insufficient stock: 400, the event is NOT written and the audit entry is NOT written (the transaction rolls back as a whole)', async () => {
    const { svc, tx, auditLog } = build({ inventoryQty: 1 }); // needs 3, only 1 available
    await expect(svc.overrideToProcessing('o1', 'sa')).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.inventory.updateMany).not.toHaveBeenCalled();
    expect(tx.orderEvent.create).not.toHaveBeenCalled();
    expect(auditLog.record).not.toHaveBeenCalled();
  });
  it('a legacy order with no stock-ledger history is reopened WITHOUT fabricating a deduction', async () => {
    const { svc, tx } = build({ stockLedger: [] });
    await svc.overrideToProcessing('o1', 'sa');
    expect(tx.inventory.updateMany).not.toHaveBeenCalled();
  });
});

describe('OrdersService - a NORMAL move to PROCESSING does not open the edit window', () => {
  it('CONFIRMED -> PROCESSING through updateStatus writes an event WITHOUT the override flag', async () => {
    const { svc, tx } = build({ role: 'STAFF', order: { id: 'o1', orderNumber: 'ORD-1', status: OrderStatus.CONFIRMED, deletedAt: null, items: [], payments: [] } });
    await svc.updateStatus('o1', OrderStatus.PROCESSING, 'staff');
    const ev = tx.orderEvent.create.mock.calls[0][0].data;
    expect(ev.metadata.superAdminOverride).toBeUndefined();
    expect(ev.note).toBeNull();
  });
  it('superAdminEditWindowOpen is false for a Super Admin when the latest status event is an ordinary one', async () => {
    const { svc, prisma } = build({ order: { id: 'o1', orderNumber: 'ORD-1', status: OrderStatus.PROCESSING, deletedAt: null, items: [], payments: [] }, latestEvent: NORMAL_EVENT });
    prisma.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    expect(await svc.superAdminEditWindowOpen('sa', 'o1')).toBe(false);
  });
  it('superAdminEditWindowOpen is true only for a Super Admin, only on Processing, only while the override is the latest event', async () => {
    const open = build({ order: { id: 'o1', orderNumber: 'ORD-1', status: OrderStatus.PROCESSING, deletedAt: null, items: [], payments: [] }, latestEvent: OVERRIDE_EVENT() });
    open.prisma.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    expect(await open.svc.superAdminEditWindowOpen('sa', 'o1')).toBe(true);

    const admin = build({ role: 'ADMIN', order: { id: 'o1', orderNumber: 'ORD-1', status: OrderStatus.PROCESSING, deletedAt: null, items: [], payments: [] }, latestEvent: OVERRIDE_EVENT() });
    admin.prisma.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    expect(await admin.svc.superAdminEditWindowOpen('admin', 'o1')).toBe(false);

    // a later status change: the order is READY_TO_SHIP and the latest event is that change
    const closed = build({ order: { id: 'o1', orderNumber: 'ORD-1', status: OrderStatus.READY_TO_SHIP, deletedAt: null, items: [], payments: [] }, latestEvent: { ...NORMAL_EVENT, toStatus: 'READY_TO_SHIP' } });
    closed.prisma.order.findUnique.mockResolvedValue({ status: OrderStatus.READY_TO_SHIP });
    expect(await closed.svc.superAdminEditWindowOpen('sa', 'o1')).toBe(false);
  });
});

describe('OrdersService.getProcessingOverrideState', () => {
  it('403 for anyone who is not a Super Admin', async () => {
    await expect(build({ role: 'ADMIN' }).svc.getProcessingOverrideState('o1', 'a')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(build({ role: 'STAFF' }).svc.getProcessingOverrideState('o1', 'a')).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('eligible order: canOverride true, editUnlocked false', async () => {
    const s = await build().svc.getProcessingOverrideState('o1', 'sa');
    expect(s).toMatchObject({ orderId: 'o1', status: 'CANCELLED', canOverride: true, editUnlocked: false, unlockedAt: null });
  });
  it('after the override: editUnlocked true with the timestamp and the previous status', async () => {
    const b = build({ order: { id: 'o1', orderNumber: 'ORD-1', status: OrderStatus.PROCESSING, deletedAt: null, items: [], payments: [] }, latestEvent: OVERRIDE_EVENT(new Date('2026-12-01T10:00:00Z')) });
    const s = await b.svc.getProcessingOverrideState('o1', 'sa');
    expect(s).toMatchObject({ canOverride: false, editUnlocked: true, unlockedAt: '2026-12-01T10:00:00.000Z', unlockedFromStatus: 'CANCELLED' });
  });
  it('ordinary Processing: stays locked', async () => {
    const b = build({ order: { id: 'o1', orderNumber: 'ORD-1', status: OrderStatus.PROCESSING, deletedAt: null, items: [], payments: [] }, latestEvent: NORMAL_EVENT });
    expect(await b.svc.getProcessingOverrideState('o1', 'sa')).toMatchObject({ canOverride: false, editUnlocked: false });
  });
});

describe('OrdersService.updateItems - the edit window (website orders)', () => {
  const dto = { items: [{ productId: 'p1', productVariationId: 'var-1', quantity: 1 }] } as any;
  const processing = { id: 'o1', orderNumber: 'ORD-1', status: OrderStatus.PROCESSING, deletedAt: null, items: [], payments: [] };

  it('an ordinary PROCESSING order stays locked, even for a Super Admin (400, no transaction)', async () => {
    const { svc, prisma } = build({ order: processing, latestEvent: NORMAL_EVENT });
    prisma.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    await expect(svc.updateItems('o1', dto, 'sa')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it.each(['ADMIN', 'STAFF'])('%s cannot edit an override-unlocked order: the window belongs to the Super Admin only (400, no transaction)', async (role) => {
    const { svc, prisma } = build({ role, order: processing, latestEvent: OVERRIDE_EVENT() });
    prisma.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    await expect(svc.updateItems('o1', dto, 'actor')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('every other status stays locked for a Super Admin as well (only PENDING and the window are editable)', async () => {
    for (const status of [OrderStatus.CONFIRMED, OrderStatus.READY_TO_SHIP, OrderStatus.SHIPPED, OrderStatus.COMPLETED, OrderStatus.CANCELLED]) {
      const { svc, prisma } = build({ order: { ...processing, status }, latestEvent: OVERRIDE_EVENT() });
      await expect(svc.updateItems('o1', dto, 'sa')).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    }
  });
  it('a Super Admin inside the window reaches the transaction (the status gate passes)', async () => {
    const { svc, prisma, tx } = build({ order: processing, latestEvent: OVERRIDE_EVENT() });
    prisma.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    tx.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    tx.order.findUniqueOrThrow.mockRejectedValue(new Error('REACHED_TRANSACTION_BODY'));
    await expect(svc.updateItems('o1', dto, 'sa')).rejects.toThrow('REACHED_TRANSACTION_BODY');
    expect(tx.order.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: OrderStatus.PROCESSING }) }));
  });
  it('the window is re-judged under the row lock: a status change that committed in between -> 409', async () => {
    const { svc, prisma, tx } = build({ order: processing, latestEvent: OVERRIDE_EVENT() });
    prisma.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    tx.orderEvent.findFirst.mockResolvedValue(NORMAL_EVENT); // inside the transaction the latest event is no longer the override
    tx.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    await expect(svc.updateItems('o1', dto, 'sa')).rejects.toBeInstanceOf(ConflictException);
  });
  it('the compare-and-swap on status fails (order moved on) -> 409, nothing edited', async () => {
    const { svc, prisma, tx } = build({ order: processing, latestEvent: OVERRIDE_EVENT(), updateManyCount: 0 });
    prisma.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    await expect(svc.updateItems('o1', dto, 'sa')).rejects.toBeInstanceOf(ConflictException);
    expect(tx.orderEvent.create).not.toHaveBeenCalled();
  });
  it('payment-activity guard preserved: a paid / refunded order stays blocked inside the window (400)', async () => {
    const { svc, prisma, tx } = build({ order: processing, latestEvent: OVERRIDE_EVENT() });
    prisma.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    tx.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    for (const paymentStatus of ['PAID', 'REFUNDED', 'PARTIALLY_REFUNDED']) {
      tx.order.findUniqueOrThrow.mockResolvedValue({ ...processing, paymentStatus, items: [], payments: [{ status: paymentStatus, txnId: 'T1' }], invoice: null });
      await expect(svc.updateItems('o1', dto, 'sa')).rejects.toThrow(/payment activity/);
    }
    expect(tx.orderEvent.create).not.toHaveBeenCalled();
  });
  it('an issued invoice still blocks a NON-override edit of a Pending order (rule unchanged)', async () => {
    const pending = { ...processing, status: OrderStatus.PENDING };
    const { svc, prisma, tx } = build({ role: 'ADMIN', order: pending });
    prisma.order.findUnique.mockResolvedValue({ status: OrderStatus.PENDING });
    tx.order.findUniqueOrThrow.mockResolvedValue({ ...pending, paymentStatus: 'UNPAID', items: [], payments: [], invoice: { id: 'inv-1' } });
    await expect(svc.updateItems('o1', dto, 'admin')).rejects.toThrow(/invoice has already been issued/);
  });
  it('an issued invoice does NOT block a Super Admin inside the window; the next guard (payment) is the one that speaks, and the invoice row is never written', async () => {
    const { svc, prisma, tx } = build({ order: processing, latestEvent: OVERRIDE_EVENT() });
    prisma.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    tx.order.findUnique.mockResolvedValue({ status: OrderStatus.PROCESSING });
    tx.order.findUniqueOrThrow.mockResolvedValue({ ...processing, paymentStatus: 'PAID', items: [], payments: [{ status: 'PAID', txnId: 'T1' }], invoice: { id: 'inv-1' } });
    const err: any = await svc.updateItems('o1', dto, 'sa').catch((e) => e);
    expect(String(err.message)).not.toMatch(/invoice has already been issued/);
    expect(String(err.message)).toMatch(/payment activity/);
    expect(tx.invoice.createMany).not.toHaveBeenCalled();
  });
});
