import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { OrderStatus, PaymentStatus, Prisma, Role } from '@prisma/client';
import { OrdersService, COD_GATEWAY, MAX_PAGE_SIZE, normalizeOrderSource } from './orders.service';
import { OrdersController } from './orders.controller';
import { computeCodFee } from './cod-fee.util';
import { classifyCodDeliveryCategory } from '../../common/bd-address/bd-address.util';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';

// ---------------------------------------------------------------------------
// Test double: a tiny in-memory database that implements ONLY the Prisma calls
// OrdersService makes. $transaction() snapshots the state first and restores
// it if the callback throws, so "rolled back" is observable in assertions
// (stock, coupon usage, orders, payments, ledger all revert together).
// This verifies OrdersService's own logic; it does NOT prove Postgres
// isolation behaviour — that needs the real-database e2e suite.
// ---------------------------------------------------------------------------
type Db = {
  products: Record<string, any>;
  variations: Record<string, any>;
  inventory: Record<string, { id: string; productVariationId: string; quantity: number }>;
  coupons: Record<string, any>;
  zones: Record<string, any>;
  users: Record<string, any>;
  orders: any[];
  payments: any[];
  ledger: any[];
  // order-history rows (OrderEvent) written inside the same transactions (rolled back with them)
  events: any[];
  invoices: any[];
  // Platform fee setting (`platform_fee` SiteSetting value); undefined = key missing.
  platformFeeSetting?: any;
  // Active DeliveryChargeRule rows returned to create().
  rules: any[];
  // Units already sold through a campaign (what orderItem.aggregate returns).
  campaignSold: number;
  // Advisory lock keys taken inside transactions, in order.
  locks: string[];
  outbox: { queue: string; name: string; payload: unknown; dedupeKey?: string; maxAttempts?: number; backoffMs?: number }[];
};

function seedDb(): Db {
  return {
    products: {
      p1: { id: 'p1', name: 'Helmet', isActive: true, isPublished: true, campaigns: [], flashSales: [] },
      p2: { id: 'p2', name: 'Gloves', isActive: true, isPublished: true, campaigns: [], flashSales: [] },
      draft: { id: 'draft', name: 'Draft item', isActive: true, isPublished: false, campaigns: [], flashSales: [] },
      off: { id: 'off', name: 'Disabled item', isActive: false, isPublished: true, campaigns: [], flashSales: [] },
    },
    variations: {
      v1: { id: 'v1', productId: 'p1', sku: 'HEL-1', price: 1000, salePrice: null, weight: 1 },
      v2: { id: 'v2', productId: 'p2', sku: 'GLV-1', price: 500, salePrice: 450, weight: 0.5 },
      vd: { id: 'vd', productId: 'draft', sku: 'DR-1', price: 100, salePrice: null, weight: 0 },
      vo: { id: 'vo', productId: 'off', sku: 'OFF-1', price: 100, salePrice: null, weight: 0 },
    },
    inventory: {
      v1: { id: 'inv1', productVariationId: 'v1', quantity: 10 },
      v2: { id: 'inv2', productVariationId: 'v2', quantity: 5 },
      vd: { id: 'invd', productVariationId: 'vd', quantity: 5 },
      vo: { id: 'invo', productVariationId: 'vo', quantity: 5 },
    },
    coupons: {
      SAVE10: {
        id: 'c1', code: 'SAVE10', isActive: true, startsAt: null, expiresAt: null,
        maxUses: null, usedCount: 0, minOrderValue: null, phoneNumber: null,
        discountScope: 'ORDER', discountType: 'PERCENTAGE', discountValue: 10,
        outsideZoneDiscountValue: null,
      },
      LAST1: {
        id: 'c2', code: 'LAST1', isActive: true, startsAt: null, expiresAt: null,
        maxUses: 1, usedCount: 0, minOrderValue: null, phoneNumber: null,
        discountScope: 'ORDER', discountType: 'FLAT', discountValue: 50,
        outsideZoneDiscountValue: null,
      },
      DEAD: {
        id: 'c3', code: 'DEAD', isActive: false, startsAt: null, expiresAt: null,
        maxUses: null, usedCount: 0, minOrderValue: null, phoneNumber: null,
        discountScope: 'ORDER', discountType: 'FLAT', discountValue: 50,
        outsideZoneDiscountValue: null,
      },
    },
    zones: {
      dhaka: {
        id: 'dhaka', zoneName: 'Dhaka', isActive: true, isDhaka: true,
        charge: 60, additionalCharge: 0, baseWeight: 1, additionalWeightUnit: 1,
      },
      off: {
        id: 'off', zoneName: 'Closed', isActive: false, isDhaka: false,
        charge: 60, additionalCharge: 0, baseWeight: 1, additionalWeightUnit: 1,
      },
    },
    users: {
      cust1: { id: 'cust1', role: Role.CUSTOMER },
      admin1: { id: 'admin1', role: Role.ADMIN },
    },
    orders: [],
    payments: [],
    ledger: [],
    events: [],
    invoices: [],
    outbox: [],
    rules: [],
    campaignSold: 0,
    locks: [],
  };
}

function buildHarness(opts?: { redisSetResult?: 'OK' | null; redisThrows?: boolean }) {
  let db = seedDb();
  const hooks: { beforeOrderCreate: null | ((d: any) => void) } = { beforeOrderCreate: null };
  let orderSeq = 0;
  let orderCounter = 0;

  const tx = {
    product: { findUnique: async ({ where }: any) => db.products[where.id] ?? null },
    productVariation: {
      findUnique: async ({ where }: any) => {
        const v = db.variations[where.id];
        return v ? { ...v, inventory: db.inventory[v.id] ?? null } : null;
      },
      findMany: async ({ where }: any) =>
        Object.values(db.variations)
          .filter((v: any) => v.productId === where.productId)
          .map((v: any) => ({ ...v, inventory: db.inventory[v.id] ?? null })),
    },
    orderItem: { aggregate: async () => ({ _sum: { quantity: db.campaignSold } }) },
    // sequential order number counter (UPDATE ... RETURNING)
    // tagged-template raw queries: the duplicate check finds nothing, the counter returns the next value
    $queryRaw: async (strings: TemplateStringsArray) =>
      strings.join('?').includes('lower("orderNumber")') ? [] : [{ n: BigInt(++orderCounter) }],
    productStore: { findMany: async () => [] },
    siteSetting: { findUnique: async () => null },
    // Only the campaign-stock advisory lock uses raw SQL in create().
    $executeRaw: async (_strings: TemplateStringsArray, ...values: any[]) => {
      db.locks.push(String(values[0]));
      return 0;
    },
    coupon: {
      findUnique: async ({ where }: any) => {
        const c = db.coupons[where.code];
        return c ? (c.__staleRead ? { ...c, usedCount: 0 } : c) : null;
      },
      updateMany: async ({ where, data }: any) => {
        const c: any = Object.values(db.coupons).find((x: any) => x.id === where.id);
        if (!c) return { count: 0 };
        if (where.usedCount?.lt !== undefined && !(c.usedCount < where.usedCount.lt)) {
          return { count: 0 };
        }
        c.usedCount += data.usedCount.increment;
        return { count: 1 };
      },
    },
    deliveryCharge: {
      findMany: async ({ where }: any) => Object.values(db.zones).filter((z: any) => z.isActive && z.isDhaka === where.isDhaka),
      findUnique: async ({ where }: any) => db.zones[where.id] ?? null,
      count: async () => Object.values(db.zones).filter((z: any) => z.isActive).length,
    },
    deliveryChargeRule: { findMany: async () => db.rules },
    order: {
      create: async ({ data }: any) => {
        // test hook: simulate a concurrent request committing the same key just before this insert
        if (hooks.beforeOrderCreate) { const f = hooks.beforeOrderCreate; hooks.beforeOrderCreate = null; f(db); }
        if (data.idempotencyKey && db.orders.some((o: any) => o.idempotencyKey === data.idempotencyKey)) {
          // what PostgreSQL's UNIQUE index raises
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002', clientVersion: 'test', meta: { target: ['idempotencyKey'] },
          });
        }
        const row = {
          id: `ord-${++orderSeq}`,
          status: OrderStatus.PENDING,
          paymentStatus: PaymentStatus.UNPAID,
          ...data,
          items: data.items.create.map((i: any, n: number) => ({ id: `it-${orderSeq}-${n}`, ...i })),
        };
        db.orders.push(row);
        return row;
      },
      findUnique: async ({ where }: any) => {
        const o = db.orders.find((x) => x.id === where.id);
        if (!o) return null;
        const code = Object.values(db.coupons).find((c: any) => c.id === o.couponId) as any;
        return { ...o, coupon: code ? { code: code.code } : null };
      },
      findUniqueOrThrow: async ({ where }: any) => db.orders.find((o) => o.id === where.id),
      updateMany: async ({ where, data }: any) => {
        const o = db.orders.find((x) => x.id === where.id && x.status === where.status);
        if (!o) return { count: 0 };
        Object.assign(o, data);
        return { count: 1 };
      },
    },
    inventory: {
      updateMany: async ({ where, data }: any) => {
        const inv: any = Object.values(db.inventory).find(
          (i: any) => i.id === where.id || i.productVariationId === where.productVariationId,
        );
        if (!inv) return { count: 0 };
        if (where.quantity?.gte !== undefined && inv.quantity < where.quantity.gte) return { count: 0 };
        inv.quantity -= data.quantity.decrement;
        return { count: 1 };
      },
      update: async ({ where, data }: any) => {
        const inv: any = Object.values(db.inventory).find((i: any) => i.id === where.id);
        inv.quantity += data.quantity.increment;
        return inv;
      },
      findUnique: async ({ where }: any) =>
        (Object.values(db.inventory) as any[]).find(
          (i) => i.productVariationId === where.productVariationId || i.id === where.id,
        ) ?? null,
      findUniqueOrThrow: async ({ where }: any) =>
        (Object.values(db.inventory) as any[]).find((i) => i.productVariationId === where.productVariationId),
    },
    stockLedger: {
      // 11EC-D / 11EC-F: the stock helpers look a replay key up and sum this order's OUT / RETURN history before restoring.
      findUnique: async ({ where }: any) => db.ledger.find((l: any) => l.dedupeKey === where.dedupeKey) ?? null,
      findMany: async ({ where }: any) =>
        db.ledger.filter((l: any) => l.refOrderId === where.refOrderId && l.inventoryId === where.inventoryId && where.type.in.includes(l.type)),
      create: async ({ data }: any) => {
        if ((tx as any).__failLedger) throw new Error('simulated ledger failure');
        db.ledger.push(data);
        return data;
      },
    },
    // 11CA item snapshots: create() reads the variation's attribute values to build the stored variant label. The
    // double carries no attribute data, so every variation resolves to "no label" (absent data stays NULL).
    productVariationAttributeValue: { findMany: async () => [] },
    campaign: { findMany: async () => [] }, // 11CA: campaign-name snapshot lookup; the double carries no names
    payment: {
      create: async ({ data }: any) => {
        db.payments.push(data);
        return data;
      },
    },
    orderEvent: {
      count: async ({ where }: any) => db.events.filter((e: any) => e.orderId === where.orderId && e.type === where.type).length,
      create: async ({ data }: any) => {
        if (data.dedupeKey && db.events.some((e: any) => e.dedupeKey === data.dedupeKey)) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002', clientVersion: 'test', meta: { target: ['dedupeKey'] },
          });
        }
        const row = { id: `ev-${db.events.length + 1}`, createdAt: new Date(), ...data };
        db.events.push(row);
        return row;
      },
    },
    invoice: {
      findUnique: async ({ where }: any) => db.invoices.find((i) => i.orderId === where.orderId) ?? null,
      // 12C-A-F3: ensureInvoice() issues via INSERT ... ON CONFLICT DO NOTHING (createMany + skipDuplicates).
      createMany: async ({ data, skipDuplicates }: any) => {
        if ((tx as any).__failInvoice) throw new Error('simulated invoice failure');
        expect(skipDuplicates).toBe(true);
        let count = 0;
        for (const d of data) {
          if (db.invoices.some((i) => i.orderId === d.orderId || i.invoiceNumber === d.invoiceNumber)) continue;
          db.invoices.push({ id: `inv-${db.invoices.length + 1}`, createdAt: new Date(), ...d });
          count++;
        }
        return { count };
      },
    },
  };

  const prisma: any = {
    siteSetting: {
      findUnique: async ({ where }: any) =>
        where.key === 'platform_fee' && db.platformFeeSetting !== undefined
          ? { key: 'platform_fee', value: db.platformFeeSetting }
          : null,
    },
    user: {
      findFirst: async ({ where }: any) => {
        const u = db.users[where.id];
        return u && u.role === where.role ? { id: u.id } : null;
      },
    },
    order: {
      // rejectIfExactDuplicate() asks for the recent orders of one phone; every other findMany caller gets nothing
      findMany: jest.fn(async (args?: any) =>
        args?.where?.customerPhone ? db.orders.filter((o: any) => o.customerPhone === args.where.customerPhone).map((o: any) => ({ items: o.items })) : []),
      count: jest.fn(async () => 0),
      findUnique: jest.fn(async ({ where }: any) => {
        const row = db.orders.find((o: any) => (where.idempotencyKey ? o.idempotencyKey === where.idempotencyKey : o.id === where.id));
        return row ? { ...row } : null;
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        if (where.OR) {
          const key = where.OR[0].id;
          const row = db.orders.find((o) => o.id === key || o.orderNumber === key);
          return row ? { ...row } : null; // a fresh read, like a real query
        }
        const row = db.orders.find((o) => o.id === where.id && o.customerId === where.customerId);
        return row ? { ...row } : null;
      }),
    },
    auditLog: { findMany: jest.fn(async () => []) },
    $transaction: async (cb: any) => {
      const snapshot = JSON.parse(JSON.stringify(db));
      try {
        return await cb(tx);
      } catch (e) {
        const concurrent = db.orders.filter((o: any) => o.__concurrent); // committed by another request: not ours to undo
        db = snapshot; // rollback
        db.orders.push(...concurrent);
        throw e;
      }
    },
  };

  const redis: any = {
    // tryLock never throws: 'unavailable' when Redis is down, 'held' when the key exists
    tryLock: jest.fn(async () => {
      if (opts?.redisThrows) return 'unavailable';
      return opts?.redisSetResult === null ? 'held' : 'acquired';
    }),
    guardQueue: jest.fn(async (op: () => Promise<unknown>) => op()),
    del: jest.fn(async () => undefined),
    delByPattern: jest.fn(async () => undefined),
    get: jest.fn(async () => null),
    set: jest.fn(async () => undefined),
  };
  const customerCoupons: any = { generateForOrder: jest.fn(async () => undefined) };
  // the order e-mail job queue is now the PostgreSQL JobsService.enqueue(queue, name, payload, opts); `add` records (name, payload)
  const emailQueue: any = { add: jest.fn(async () => undefined) };
  emailQueue.enqueue = jest.fn(async (queue: string, name: string, payload: unknown, o?: any) => {
    await emailQueue.add(name, payload);
    // like JobsService: with { tx } the job is a PostgreSQL row inside the caller's transaction
    if (o?.tx) db.outbox.push({ queue, name, payload, dedupeKey: o.dedupeKey, maxAttempts: o.maxAttempts, backoffMs: o.backoffMs });
    return 'job-1';
  });
  emailQueue.nudge = jest.fn();
  const permissions: any = { userHasPermission: jest.fn(async () => true) };
  const productLive: any = { publish: jest.fn() };
  const auditLog: any = { record: jest.fn(async () => undefined) };

  const service = new OrdersService(
    prisma, redis, customerCoupons, emailQueue, permissions, productLive, auditLog,
  );
  return {
    service, prisma, redis, emailQueue, permissions, auditLog, productLive, customerCoupons, hooks,
    get db() { return db; },
    failLedger: () => { (tx as any).__failLedger = true; },
    failInvoice: () => { (tx as any).__failInvoice = true; },
  };
}

const KEY = '3f2b8c1e-aaaa-4bbb-8ccc-123456789abc';

const baseDto = (over: any = {}) => ({
  customerName: 'Rahim Ahmed',
  customerPhone: '01712345678',
  shippingAddress: 'House 1, Road 2, Dhanmondi, Dhaka',
  items: [{ productId: 'p1', productVariationId: 'v1', quantity: 2 }],
  deliveryZoneId: 'dhaka',
  ...over,
});

const adminDto = (over: any = {}) => baseDto({ sourcePlatform: 'BIKUBUY', ...over });

describe('OrdersService.create — storefront COD checkout', () => {
  // 1. Valid customer COD order creation
  it('creates a COD order with item snapshots, stock deduction, ledger and an UNPAID COD payment', async () => {
    const h = buildHarness();
    const order: any = await h.service.create(baseDto({ customerEmail: 'rahim@example.com' }) as any, 'cust1');

    expect(order.orderNumber).toMatch(/^BK\d{6}$/);
    expect(order.customerId).toBe('cust1');
    expect(h.db.orders[0].createdById).toBeNull(); // storefront order: no admin creator
    expect(order.items[0]).toMatchObject({
      productNameSnapshot: 'Helmet', skuSnapshot: 'HEL-1', unitPrice: 1000, quantity: 2, lineTotal: 2000,
    });
    expect(h.db.inventory.v1.quantity).toBe(8);
    expect(h.db.ledger).toHaveLength(1);
    expect(h.db.ledger[0]).toMatchObject({ type: 'OUT', quantity: -2, refOrderId: order.id });
    expect(h.db.payments).toEqual([
      expect.objectContaining({ gateway: COD_GATEWAY, status: PaymentStatus.UNPAID, amount: 2080 }),
    ]);
    // The confirmation e-mail job was written to the outbox INSIDE the order transaction.
    expect(h.emailQueue.add).toHaveBeenCalledWith('order-email', { orderId: order.id, event: 'order-placed' });
    expect(h.db.outbox).toEqual([
      expect.objectContaining({ queue: 'order-email', payload: { orderId: order.id, event: 'order-placed' }, dedupeKey: `order-email:${order.id}:order-placed`, maxAttempts: 6, backoffMs: 30000 }),
    ]);
  });

  it('outbox write failure aborts the transaction: NO order, NO stock change, and a retry with the same key then succeeds', async () => {
    const h = buildHarness();
    const dto = baseDto({ customerEmail: 'rahim@example.com', idempotencyKey: KEY });
    h.emailQueue.enqueue.mockRejectedValueOnce(new Error('job store unavailable'));
    await expect(h.service.create(dto as any)).rejects.toThrow(/job store unavailable/);
    expect(h.db.orders).toHaveLength(0);
    expect(h.db.inventory.v1.quantity).toBe(10);
    expect(h.db.outbox).toHaveLength(0);
    const order: any = await h.service.create(dto as any);
    expect(order.orderNumber).toMatch(/^BK\d{6}$/);
    expect(h.db.inventory.v1.quantity).toBe(8);
    expect(h.db.outbox).toHaveLength(1);
  });

  it('every post-commit step failing (cache, live stock, coupon, queue nudge) still returns the committed order', async () => {
    const h = buildHarness();
    h.productLive.publish.mockImplementation(() => { throw new Error('sse down'); });
    h.customerCoupons.generateForOrder.mockRejectedValueOnce(new Error('coupon svc down'));
    h.emailQueue.nudge.mockImplementation(() => { throw new Error('nudge failed'); });
    h.redis.del.mockRejectedValue(new Error('redis down'));
    const order: any = await h.service.create(baseDto({ customerEmail: 'a@b.co' }) as any);
    expect(order.orderNumber).toMatch(/^BK\d{6}$/);
    expect(h.db.orders).toHaveLength(1);
    expect(h.db.inventory.v1.quantity).toBe(8);
  });

  it('rejects unsupported payment gateway labels at checkout', async () => {
    const h = buildHarness();
    await expect(h.service.create(baseDto({ paymentGateway: 'bKash' }) as any)).rejects.toThrow(/Only Cash on Delivery/);
  });

  it('derives the checkout delivery zone from the validated address and ignores a submitted outside zone id', async () => {
    const h = buildHarness();
    const order: any = await h.service.create(baseDto({
      address: { divisionId: 'dhaka-division', districtId: 'dhaka', thanaId: 'dhaka.adabor', line: 'Road 1' },
      deliveryZoneId: 'off',
    }) as any, undefined, { requireDeliveryLocation: true });
    expect(order.deliveryZoneId).toBe('dhaka');
    expect(order.deliveryCharge).toBe(60);
  });

  it('ignores a customerId smuggled in by a guest (guest orders have no customer)', async () => {
    const h = buildHarness();
    const order: any = await h.service.create(baseDto({ customerId: 'cust1' }) as any);
    expect(order.customerId).toBeNull();
  });

  // 2. Invalid or unavailable product / variation rejection
  it.each([
    ['unknown product', { items: [{ productId: 'nope', quantity: 1 }] }, /not found/],
    ['variation of another product', { items: [{ productId: 'p1', productVariationId: 'v2', quantity: 1 }] }, /not found for this product/],
    ['unpublished product', { items: [{ productId: 'draft', productVariationId: 'vd', quantity: 1 }] }, /not available/],
    ['inactive product', { items: [{ productId: 'off', productVariationId: 'vo', quantity: 1 }] }, /not available/],
    ['insufficient stock', { items: [{ productId: 'p1', productVariationId: 'v1', quantity: 11 }] }, /Insufficient stock/],
  ])('rejects %s and changes nothing', async (_name, over, message) => {
    const h = buildHarness();
    await expect(h.service.create(baseDto(over) as any)).rejects.toThrow(message as RegExp);
    expect(h.db.orders).toHaveLength(0);
    expect(h.db.ledger).toHaveLength(0);
    expect(h.db.payments).toHaveLength(0);
    expect(h.db.inventory.v1.quantity).toBe(10);
    expect(h.emailQueue.add).not.toHaveBeenCalled();
  });

  // 3. Server-side total calculation
  it('computes subtotal / discount / delivery / total on the server, ignoring any client figures', async () => {
    const h = buildHarness();
    const order: any = await h.service.create(
      baseDto({
        items: [
          { productId: 'p1', productVariationId: 'v1', quantity: 1 }, // 1000
          { productId: 'p2', productVariationId: 'v2', quantity: 2 }, // 450 sale price x2 = 900
        ],
        couponCode: 'SAVE10',
        // hostile client values that must have no effect:
        deliveryCharge: 0,
        subtotal: 1, total: 1, unitPrice: 1,
      }) as any,
    );
    expect(order.subtotal).toBe(1900);
    expect(order.discountAmount).toBe(190); // 10% of 1900
    expect(order.deliveryCharge).toBe(60); // zone charge, not the client's 0
    // MP11: COD fee = 1% of the product price (subtotal 1900, before the coupon) = 19; no Platform Fee
    expect(order.platformFee).toBe(19);
    expect(order.feeKind).toBe('COD');
    expect(order.total).toBe(1900 - 190 + 60 + 19);
    expect(h.db.coupons.SAVE10.usedCount).toBe(1);
  });

  // 4. Invalid coupon / delivery-charge handling
  it('rejects an inactive coupon', async () => {
    const h = buildHarness();
    await expect(h.service.create(baseDto({ couponCode: 'DEAD' }) as any)).rejects.toThrow(/Invalid or inactive coupon/);
    expect(h.db.orders).toHaveLength(0);
  });

  it('rejects an unknown coupon', async () => {
    const h = buildHarness();
    await expect(h.service.create(baseDto({ couponCode: 'NOPE' }) as any)).rejects.toThrow(BadRequestException);
  });

  it('rejects an inactive delivery zone', async () => {
    const h = buildHarness();
    await expect(h.service.create(baseDto({ deliveryZoneId: 'off' }) as any)).rejects.toThrow(/delivery zone is not available/);
  });

  it('does NOT let a client skip delivery charge by omitting the zone (zone is mandatory when zones exist)', async () => {
    const h = buildHarness();
    await expect(
      h.service.create(baseDto({ deliveryZoneId: undefined, deliveryCharge: 0 }) as any),
    ).rejects.toThrow(/select a delivery area/);
    expect(h.db.orders).toHaveLength(0);
  });

  it('the last use of a limited coupon can be claimed exactly once (atomic claim, stale read)', async () => {
    const h = buildHarness();
    await h.service.create(baseDto({ couponCode: 'LAST1', customerPhone: '01711111111' }) as any);
    expect(h.db.coupons.LAST1.usedCount).toBe(1);

    // Race: a second request read the coupon BEFORE the first one committed,
    // so its read-side check still sees usedCount = 0 and passes. Only the
    // guarded UPDATE (usedCount < maxUses) can stop it.
    h.db.coupons.LAST1.__staleRead = true;
    await expect(
      h.service.create(baseDto({ couponCode: 'LAST1', customerPhone: '01722222222' }) as any),
    ).rejects.toThrow(/usage limit/);
    expect(h.db.coupons.LAST1.usedCount).toBe(1); // never exceeds maxUses
    expect(h.db.orders).toHaveLength(1); // loser rolled back entirely
    expect(h.db.inventory.v1.quantity).toBe(8); // loser's stock deduction rolled back
  });

  // 5. Duplicate submission / retry behaviour
  it('rejects a concurrent double submit while the first is in flight (lock held)', async () => {
    const h = buildHarness({ redisSetResult: null });
    await expect(h.service.create(baseDto() as any)).rejects.toThrow(ConflictException);
    expect(h.db.orders).toHaveLength(0);
    expect(h.db.inventory.v1.quantity).toBe(10);
  });

  it('rejects an exact resubmission of a recent order (DB check)', async () => {
    const h = buildHarness();
    h.prisma.order.findMany.mockResolvedValueOnce([
      { items: [{ productId: 'p1', productVariationId: 'v1', quantity: 2 }] },
    ]);
    await expect(h.service.create(baseDto() as any)).rejects.toThrow(/already been placed/);
    expect(h.db.orders).toHaveLength(0);
  });

  it('releases the submission lock when creation fails so the customer can retry', async () => {
    const h = buildHarness();
    await expect(
      h.service.create(baseDto({ items: [{ productId: 'p1', productVariationId: 'v1', quantity: 99 }] }) as any),
    ).rejects.toThrow(/Insufficient stock/);
    expect(h.redis.del).toHaveBeenCalledWith(expect.stringContaining('order:submit-lock:01712345678'));
  });

  it('a Redis outage never blocks or corrupts order creation (falls back to DB checks)', async () => {
    const h = buildHarness({ redisThrows: true });
    const order: any = await h.service.create(baseDto() as any);
    expect(order.orderNumber).toBeDefined();
    expect(h.db.inventory.v1.quantity).toBe(8);
  });

  // 6. Rollback after a simulated failure
  it('rolls back order, stock, coupon usage and payment when a late step fails', async () => {
    const h = buildHarness();
    h.failLedger();
    await expect(
      h.service.create(baseDto({ couponCode: 'SAVE10' }) as any),
    ).rejects.toThrow(/simulated ledger failure/);
    expect(h.db.orders).toHaveLength(0);
    expect(h.db.payments).toHaveLength(0);
    expect(h.db.ledger).toHaveLength(0);
    expect(h.db.inventory.v1.quantity).toBe(10);
    expect(h.db.coupons.SAVE10.usedCount).toBe(0);
    // No post-commit side effects for an order that never existed.
    expect(h.emailQueue.add).not.toHaveBeenCalled();
    expect(h.productLive.publish).not.toHaveBeenCalled();
    expect(h.customerCoupons.generateForOrder).not.toHaveBeenCalled();
  });
});

describe('OrdersService.createAsAdmin / previewAsAdmin — manual orders', () => {
  // 11. Manual admin order with multiple items
  it('creates a multi-item order recording the creating admin and optional customer link', async () => {
    const h = buildHarness();
    const order: any = await h.service.createAsAdmin(
      adminDto({
        customerId: 'cust1',
        items: [
          { productId: 'p1', productVariationId: 'v1', quantity: 1 },
          { productId: 'p2', productVariationId: 'v2', quantity: 3 },
        ],
      }) as any,
      'admin1',
    );
    expect(order.createdById).toBe('admin1');
    expect(order.customerId).toBe('cust1');
    expect(order.items).toHaveLength(2);
    expect(order.subtotal).toBe(1000 + 450 * 3);
    expect(h.db.inventory.v1.quantity).toBe(9);
    expect(h.db.inventory.v2.quantity).toBe(2);
    expect(h.db.ledger).toHaveLength(2);
    expect(h.auditLog.record).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'admin1', action: 'order.create_manual', module: 'orders', entityId: order.id }),
    );
  });

  it('supports a guest (no customer account) manual order', async () => {
    const h = buildHarness();
    const order: any = await h.service.createAsAdmin(adminDto() as any, 'admin1');
    expect(order.customerId).toBeNull();
    expect(order.createdById).toBe('admin1');
  });

  it('rejects a customerId that is not a real customer account (e.g. an admin user or unknown id)', async () => {
    const h = buildHarness();
    await expect(h.service.createAsAdmin(adminDto({ customerId: 'admin1' }) as any, 'admin1')).rejects.toThrow(/customer was not found/);
    await expect(h.service.createAsAdmin(adminDto({ customerId: 'ghost' }) as any, 'admin1')).rejects.toThrow(BadRequestException);
    expect(h.db.orders).toHaveLength(0);
  });

  // 12. Consistent calculation + stock rules between storefront and admin
  it('produces identical totals, snapshots, stock and payment rules as a storefront order for the same cart', async () => {
    const a = buildHarness();
    const b = buildHarness();
    const dto = adminDto({ couponCode: 'SAVE10', items: [
      { productId: 'p1', productVariationId: 'v1', quantity: 2 },
      { productId: 'p2', productVariationId: 'v2', quantity: 1 },
    ] });
    // Admin orders carry no fee; the storefront twin carries the COD fee, compared separately below.
    const storefront: any = await a.service.create(dto as any, 'cust1');
    const admin: any = await b.service.createAsAdmin({ ...dto, customerId: 'cust1' } as any, 'admin1');

    for (const f of ['subtotal', 'discountAmount', 'deliveryCharge', 'deliveryZoneNameSnapshot']) {
      expect(admin[f]).toEqual(storefront[f]);
    }
    expect(Number(storefront.total)).toBe(Number(admin.total) + Number(storefront.platformFee));
    expect(admin.items.map((i: any) => [i.productNameSnapshot, i.unitPrice, i.quantity, i.lineTotal]))
      .toEqual(storefront.items.map((i: any) => [i.productNameSnapshot, i.unitPrice, i.quantity, i.lineTotal]));
    expect(b.db.inventory).toEqual(a.db.inventory);
    const adminPayment = (b.db as {
      payments: { gateway: string; status: string; amount: number }[];
    }).payments[0];
    const storefrontPayment = (a.db as {
      payments: { gateway: string; status: string; amount: number }[];
    }).payments[0];
    expect(adminPayment).toMatchObject({
      gateway: storefrontPayment.gateway,
      status: storefrontPayment.status,
      amount: Number((admin as { total: unknown }).total),
    });
    expect(storefrontPayment.amount).toBe(
      Number((storefront as { total: unknown }).total),
    );
    expect(b.db.ledger.map((l: any) => [l.type, l.quantity])).toEqual(a.db.ledger.map((l: any) => [l.type, l.quantity]));
  });

  it('admin orders enforce the same availability rules (unpublished product, stock)', async () => {
    const h = buildHarness();
    await expect(
      h.service.createAsAdmin(adminDto({ items: [{ productId: 'draft', productVariationId: 'vd', quantity: 1 }] }) as any, 'admin1'),
    ).rejects.toThrow(/not available/);
    await expect(
      h.service.createAsAdmin(adminDto({ items: [{ productId: 'p1', productVariationId: 'v1', quantity: 50 }] }) as any, 'admin1'),
    ).rejects.toThrow(/Insufficient stock/);
  });

  it('preview returns server-computed totals and persists NOTHING (stock, coupon, orders untouched)', async () => {
    const h = buildHarness();
    const preview: any = await h.service.previewAsAdmin(adminDto({ couponCode: 'SAVE10' }) as any, 'admin1');
    expect(preview).toMatchObject({ subtotal: 2000, discountAmount: 200, deliveryCharge: 60, total: 1860, paymentMethod: 'cod' });
    expect(preview.items[0]).toMatchObject({ productName: 'Helmet', unitPrice: 1000, lineTotal: 2000, availableStock: 10 });
    expect(h.db.orders).toHaveLength(0);
    expect(h.db.inventory.v1.quantity).toBe(10);
    expect(h.db.coupons.SAVE10.usedCount).toBe(0);
    expect(h.emailQueue.add).not.toHaveBeenCalled();
    expect(h.redis.tryLock).not.toHaveBeenCalled(); // no submission lock for a preview
  });

  it('preview total equals the total of the order then actually created', async () => {
    const h = buildHarness();
    const dto = adminDto({ couponCode: 'SAVE10' }) as any;
    const preview: any = await h.service.previewAsAdmin(dto, 'admin1');
    const order: any = await h.service.createAsAdmin(dto, 'admin1');
    expect(Number(order.total)).toBe(preview.total);
  });
});

// 7. Unauthorized admin order creation is rejected (backend-enforced)
describe('Admin order creation authorization', () => {
  const proto: any = OrdersController.prototype;
  const meta = (key: string, fn: any) => Reflect.getMetadata(key, fn);

  it.each(['createAsAdmin', 'previewAsAdmin'])('%s is restricted to admin tiers AND the orders.create permission', (name) => {
    expect(meta(ROLES_KEY, proto[name])).toEqual([Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF]);
    expect(meta(PERMISSIONS_KEY, proto[name])).toEqual(['orders.create']);
  });

  const ctx = (user: any, handler: any) => ({
    getHandler: () => handler,
    getClass: () => OrdersController,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  }) as any;
  const reflector = { getAllAndOverride: (key: string, targets: any[]) => meta(key, targets[0]) } as any;

  it('RolesGuard rejects a customer token and an anonymous request', () => {
    const guard = new RolesGuard(reflector);
    expect(() => guard.canActivate(ctx({ id: 'cust1', role: Role.CUSTOMER }, proto.createAsAdmin))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(ctx(undefined, proto.createAsAdmin))).toThrow(ForbiddenException);
  });

  it('PermissionsGuard rejects a staff user lacking orders.create and allows one that has it', async () => {
    const denied = new PermissionsGuard(reflector, { userHasAnyPermission: async () => false } as any);
    await expect(denied.canActivate(ctx({ id: 's1', role: Role.STAFF }, proto.createAsAdmin))).rejects.toThrow(ForbiddenException);
    const allowed = new PermissionsGuard(reflector, {
      userHasAnyPermission: async (_id: string, keys: string[]) => keys.includes('orders.create'),
    } as any);
    await expect(allowed.canActivate(ctx({ id: 'a1', role: Role.ADMIN }, proto.createAsAdmin))).resolves.toBe(true);
  });

  it('every admin order read/write route carries a granular permission', () => {
    for (const name of ['findAll', 'findOne', 'history', 'update', 'updateStatus', 'updatePaymentStatus', 'remove']) {
      expect(meta(PERMISSIONS_KEY, proto[name])?.length).toBeGreaterThan(0);
    }
  });
});

// 8. Customer cannot read another customer's order
describe('Customer order access', () => {
  it("findMyOrder returns the customer's own order", async () => {
    const h = buildHarness();
    const order: any = await h.service.create(baseDto() as any, 'cust1');
    await expect(h.service.findMyOrder('cust1', order.id)).resolves.toMatchObject({ id: order.id });
  });

  it("findMyOrder refuses another customer's order with 404 (no existence leak)", async () => {
    const h = buildHarness();
    const order: any = await h.service.create(baseDto() as any, 'cust1');
    await expect(h.service.findMyOrder('cust2', order.id)).rejects.toThrow(NotFoundException);
  });
});

// 9 + 10. Status transitions and stock side effects
describe('OrdersService.updateStatus', () => {
  async function placed(h: ReturnType<typeof buildHarness>) {
    const order: any = await h.service.create(baseDto() as any, 'cust1');
    // findOne() reads via prisma.order.findFirst → make it return the live row
    return order;
  }

  // 9. valid / invalid transitions
  it('allows PENDING → CONFIRMED and rejects PENDING → COMPLETED', async () => {
    const h = buildHarness();
    const order = await placed(h);
    await expect(h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1')).resolves.toMatchObject({ status: OrderStatus.CONFIRMED });
    await expect(h.service.updateStatus(order.id, OrderStatus.COMPLETED, 'admin1')).rejects.toThrow(/Cannot move an order/);
  });

  it('requires the per-status permission (e.g. orders.cancel) and writes nothing when missing', async () => {
    const h = buildHarness();
    const order = await placed(h);
    h.permissions.userHasPermission.mockImplementation(async (_id: string, key: string) => key !== 'orders.cancel');
    await expect(h.service.updateStatus(order.id, OrderStatus.CANCELLED, 'staff1')).rejects.toThrow(/orders\.cancel/);
    expect(h.db.orders[0].status).toBe(OrderStatus.PENDING);
    expect(h.db.inventory.v1.quantity).toBe(8);
  });

  it('is a no-op (no second transition) when the status is unchanged', async () => {
    const h = buildHarness();
    const order = await placed(h);
    await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1');
    const before = h.auditLog.record.mock.calls.length;
    await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1');
    expect(h.auditLog.record.mock.calls.length).toBe(before);
  });

  // 10. cancellation / failed delivery stock side effects incl. duplicate retries
  it('cancelling restocks exactly once; a retried cancel does not restock again', async () => {
    const h = buildHarness();
    const order = await placed(h);
    expect(h.db.inventory.v1.quantity).toBe(8);

    await h.service.updateStatus(order.id, OrderStatus.CANCELLED, 'admin1');
    expect(h.db.inventory.v1.quantity).toBe(10);
    expect(h.db.ledger.filter((l: any) => l.type === 'RETURN')).toHaveLength(1);

    await h.service.updateStatus(order.id, OrderStatus.CANCELLED, 'admin1'); // retry
    expect(h.db.inventory.v1.quantity).toBe(10);
    expect(h.db.ledger.filter((l: any) => l.type === 'RETURN')).toHaveLength(1);
  });

  it('a lost compare-and-swap race (concurrent cancel) raises Conflict and restocks nothing twice', async () => {
    const h = buildHarness();
    const order = await placed(h);
    // Another request wins the race between our read and our guarded write:
    const row = h.db.orders[0];
    const realFindFirst = h.prisma.order.findFirst;
    h.prisma.order.findFirst = jest.fn(async (args: any) => {
      const found = await realFindFirst(args);
      // return a stale snapshot (still PENDING) while the DB row is already CANCELLED
      const stale = { ...found };
      row.status = OrderStatus.CANCELLED;
      return stale;
    });
    await expect(h.service.updateStatus(order.id, OrderStatus.CANCELLED, 'admin1')).rejects.toThrow(ConflictException);
    expect(h.db.inventory.v1.quantity).toBe(8); // untouched by the loser
    expect(h.db.ledger.filter((l: any) => l.type === 'RETURN')).toHaveLength(0);
  });

  it('FAILED_DELIVERY (from SHIPPED) restocks once; COD payment is NOT auto-marked paid by delivery', async () => {
    const h = buildHarness();
    const order = await placed(h);
    for (const s of [OrderStatus.CONFIRMED, OrderStatus.PROCESSING, OrderStatus.READY_TO_SHIP, OrderStatus.SHIPPED]) {
      await h.service.updateStatus(order.id, s, 'admin1');
    }
    await h.service.updateStatus(order.id, OrderStatus.FAILED_DELIVERY, 'admin1');
    expect(h.db.inventory.v1.quantity).toBe(10);
    await h.service.updateStatus(order.id, OrderStatus.FAILED_DELIVERY, 'admin1');
    expect(h.db.inventory.v1.quantity).toBe(10);
    expect(h.db.orders[0].paymentStatus).toBe(PaymentStatus.UNPAID);
  });

  it('delivering (COMPLETED) never auto-marks the COD order as paid and does not touch stock', async () => {
    const h = buildHarness();
    const order = await placed(h);
    for (const s of [OrderStatus.CONFIRMED, OrderStatus.PROCESSING, OrderStatus.READY_TO_SHIP, OrderStatus.SHIPPED, OrderStatus.COMPLETED]) {
      await h.service.updateStatus(order.id, s, 'admin1');
    }
    expect(h.db.orders[0].paymentStatus).toBe(PaymentStatus.UNPAID);
    expect(h.db.inventory.v1.quantity).toBe(8);
  });

  it('records each admin status change in the audit log', async () => {
    const h = buildHarness();
    const order = await placed(h);
    await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1');
    expect(h.auditLog.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'admin1', action: 'order.status_change', module: 'orders',
        before: { status: OrderStatus.PENDING }, after: expect.objectContaining({ status: OrderStatus.CONFIRMED }),
      }),
    );
  });

  it('an audit-log failure never fails the status change', async () => {
    const h = buildHarness();
    const order = await placed(h);
    h.auditLog.record.mockRejectedValue(new Error('audit table down'));
    await expect(h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1')).resolves.toMatchObject({ status: OrderStatus.CONFIRMED });
  });
});

describe('OrdersService.updatePaymentStatus (COD collection)', () => {
  it('refuses to record collected cash on a cancelled order', async () => {
    const h = buildHarness();
    const order: any = await h.service.create(baseDto() as any);
    await h.service.updateStatus(order.id, OrderStatus.CANCELLED, 'admin1');
    await expect(h.service.updatePaymentStatus(order.id, PaymentStatus.PAID, 'admin1')).rejects.toThrow(/Cannot record a payment/);
  });
});

describe('OrdersService.findAll — bounded, server-side filtering', () => {
  it('caps page size, applies status/payment/date/COD/search filters in the DB query', async () => {
    const h = buildHarness();
    await h.service.findAll({
      page: 0, limit: 100000, search: ' 0171 ', status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.UNPAID, dateFrom: '2026-10-01', dateTo: '2026-10-05',
      paymentMethod: 'cod', source: 'admin',
    });
    const args = h.prisma.order.findMany.mock.calls[0][0];
    expect(args.take).toBe(MAX_PAGE_SIZE);
    expect(args.skip).toBe(0);
    expect(args.where.status).toBe(OrderStatus.PENDING);
    expect(args.where.paymentStatus).toBe(PaymentStatus.UNPAID);
    expect(args.where.createdAt.gte).toBeInstanceOf(Date);
    expect(args.where.createdAt.lte).toBeInstanceOf(Date);
    expect(args.where.payments.some.gateway.equals).toBe('cod');
    expect(args.where.createdById).toEqual({ not: null });
    expect(args.where.OR).toHaveLength(6); // order no., customer, phone, platform name, external order id, item SKU (11EK)
    expect(args.where.OR[0].orderNumber.contains).toBe('0171');
    expect(args.where.OR.some((c: any) => c.externalOrderId?.contains === '0171')).toBe(true);
    // list rows are a narrow select with an item COUNT, not every item row
    expect(args.select._count).toBeDefined();
    expect(args.include).toBeUndefined();
    // 11CC-D: the list carries what the admin UI needs to hide Delete on imported (stock-neutral) orders
    expect(args.select.importSource).toBe(true);
    expect(args.select.creationChannel).toBe(true);
  });

  it('rejects malformed dates instead of silently ignoring them', async () => {
    const h = buildHarness();
    await expect(h.service.findAll({ dateFrom: 'not-a-date' })).rejects.toThrow(BadRequestException);
  });
});

// 13. Cache invalidation after order / status changes
describe('Cache invalidation', () => {
  it('order creation refreshes the affected products\' cached payloads after commit', async () => {
    const h = buildHarness();
    h.prisma.productVariation = { findMany: jest.fn(async () => [{ product: { id: 'p1', slug: 'helmet' } }]) };
    await h.service.create(baseDto() as any);
    expect(h.prisma.productVariation.findMany).toHaveBeenCalled();
    expect(h.redis.del.mock.calls.length + h.redis.delByPattern.mock.calls.length).toBeGreaterThan(0);
    expect(h.productLive.publish).toHaveBeenCalled();
  });

  it('a status change that moves stock (cancel) refreshes product caches; a non-stock change does not', async () => {
    const h = buildHarness();
    h.prisma.productVariation = { findMany: jest.fn(async () => [{ product: { id: 'p1', slug: 'helmet' } }]) };
    const order: any = await h.service.create(baseDto() as any);
    h.prisma.productVariation.findMany.mockClear();
    h.productLive.publish.mockClear();

    await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1');
    expect(h.prisma.productVariation.findMany).not.toHaveBeenCalled();

    await h.service.updateStatus(order.id, OrderStatus.CANCELLED, 'admin1');
    expect(h.prisma.productVariation.findMany).toHaveBeenCalled();
    expect(h.productLive.publish).toHaveBeenCalled();
  });

  it('a Redis failure during cache refresh does not fail an already-committed order', async () => {
    const h = buildHarness();
    h.prisma.productVariation = { findMany: jest.fn(async () => { throw new Error('redis/db hiccup'); }) };
    const order: any = await h.service.create(baseDto() as any);
    expect(order.orderNumber).toBeDefined();
    expect(h.db.orders).toHaveLength(1);
  });
});

describe('OrdersService.searchProductsForOrder (admin picker)', () => {
  it('only offers active + published products, bounded, with the effective price and stock', async () => {
    const h = buildHarness();
    h.prisma.product = {
      findMany: jest.fn(async () => [
        {
          id: 'p1', name: 'Helmet', thumbnail: null, campaigns: [], flashSales: [],
          variations: [
            { id: 'v1', sku: 'HEL-1', price: 1000, salePrice: 900, weight: 1, inventory: { quantity: 7 }, attributeValues: [
              { customValue: null, option: { label: 'Red' }, attribute: { name: 'Color' } },
            ] },
          ],
        },
      ]),
    };
    const out: any[] = await h.service.searchProductsForOrder(' hel ', 9999);
    const args = h.prisma.product.findMany.mock.calls[0][0];
    expect(args.where.isActive).toBe(true);
    expect(args.where.isPublished).toBe(true);
    expect(args.take).toBe(20);
    expect(args.where.OR).toHaveLength(3);
    expect(out[0].variations[0]).toMatchObject({ id: 'v1', unitPrice: 900, stock: 7, label: 'Color: Red' });
  });
});


// ===========================================================================
// P1 — sales source tracking
// ===========================================================================
describe('Sales source / platform tracking', () => {
  it('a storefront order is recorded as Bikubuy (and the customer never sees source data)', async () => {
    const h = buildHarness();
    const order: any = await h.service.create(baseDto() as any, 'cust1');
    expect(h.db.orders[0]).toMatchObject({ sourcePlatform: 'BIKUBUY', sourceName: null, sourceUrl: null });
    // customer-facing result strips admin-only metadata
    expect(order.sourcePlatform).toBeUndefined();
    expect(order.sourceUrl).toBeUndefined();
    expect(order.createdById).toBeUndefined();
  });

  it('a storefront client cannot choose its own source (value is always set server-side)', async () => {
    const h = buildHarness();
    await h.service.create(baseDto({ sourcePlatform: 'FACEBOOK', sourceUrl: 'https://x.test' }) as any);
    expect(h.db.orders[0].sourcePlatform).toBe('BIKUBUY');
    expect(h.db.orders[0].sourceUrl).toBeNull();
  });

  it('a manual order records a selected social platform with an optional link', async () => {
    const h = buildHarness();
    await h.service.createAsAdmin(
      adminDto({ sourcePlatform: 'FACEBOOK', sourceUrl: 'https://facebook.com/bikubuy/posts/123' }) as any,
      'admin1',
    );
    expect(h.db.orders[0]).toMatchObject({
      sourcePlatform: 'FACEBOOK', sourceName: null, sourceUrl: 'https://facebook.com/bikubuy/posts/123',
    });
  });

  it('a manual order records a custom marketplace name + normalised URL', async () => {
    const h = buildHarness();
    await h.service.createAsAdmin(
      adminDto({ sourcePlatform: 'WEBSITE', sourceName: '  Daraz   BD ', sourceUrl: ' https://www.daraz.com.bd/order/9 ' }) as any,
      'admin1',
    );
    expect(h.db.orders[0]).toMatchObject({
      sourcePlatform: 'WEBSITE', sourceName: 'Daraz BD', sourceUrl: 'https://www.daraz.com.bd/order/9',
    });
  });

  it('platform is independent of payment and status: a Facebook COD order starts Pending/Unpaid like any other', async () => {
    const h = buildHarness();
    const order: any = await h.service.createAsAdmin(adminDto({ sourcePlatform: 'FACEBOOK' }) as any, 'admin1');
    expect(order.status).toBe(OrderStatus.PENDING);
    expect(order.paymentStatus).toBe(PaymentStatus.UNPAID);
    expect(h.db.payments[0].gateway).toBe(COD_GATEWAY);
  });

  it('requires a platform on manual orders', async () => {
    const h = buildHarness();
    await expect(h.service.createAsAdmin(baseDto() as any, 'admin1')).rejects.toThrow(/Select the sales platform/);
    expect(h.db.orders).toHaveLength(0);
  });

  describe('normalizeOrderSource', () => {
    it('OTHER / WEBSITE need a name', () => {
      expect(() => normalizeOrderSource({ sourcePlatform: 'OTHER' as any })).toThrow(/platform name/);
      expect(() => normalizeOrderSource({ sourcePlatform: 'WEBSITE' as any, sourceName: '   ' })).toThrow(/platform name/);
    });
    it('a URL is never required for any channel', () => {
      for (const p of ['BIKUBUY', 'FACEBOOK', 'INSTAGRAM', 'WHATSAPP', 'TIKTOK']) {
        expect(normalizeOrderSource({ sourcePlatform: p as any }).sourceUrl).toBeNull();
      }
      expect(normalizeOrderSource({ sourcePlatform: 'OTHER' as any, sourceName: 'Phone call' }).sourceUrl).toBeNull();
    });
    it('rejects malformed and non-http(s) URLs', () => {
      expect(() => normalizeOrderSource({ sourcePlatform: 'FACEBOOK' as any, sourceUrl: 'not a url' })).toThrow(/valid URL/);
      expect(() => normalizeOrderSource({ sourcePlatform: 'FACEBOOK' as any, sourceUrl: 'javascript:alert(1)' })).toThrow(/http/);
      expect(() => normalizeOrderSource({ sourcePlatform: 'FACEBOOK' as any, sourceUrl: 'ftp://x.test/a' })).toThrow(/http/);
    });
    it('rejects an unknown platform value and an over-long name', () => {
      expect(() => normalizeOrderSource({ sourcePlatform: 'MYSPACE' as any })).toThrow(BadRequestException);
      expect(() => normalizeOrderSource({ sourcePlatform: 'OTHER' as any, sourceName: 'x'.repeat(81) })).toThrow(/80/);
    });
    it('drops a custom name for the Bikubuy channel', () => {
      expect(normalizeOrderSource({ sourcePlatform: 'BIKUBUY' as any, sourceName: 'whatever' }).sourceName).toBeNull();
    });
  });
});

describe('Orders created before source tracking (platform = null) stay readable', () => {
  it('customer view works for a legacy order with no source and never leaks source fields', async () => {
    const h = buildHarness();
    h.db.orders.push({
      id: 'legacy-1', orderNumber: 'ORD-OLD', status: OrderStatus.PENDING, customerId: 'cust1',
      sourcePlatform: null, sourceName: null, sourceUrl: null, createdById: null,
      items: [], payments: [], invoice: { id: 'i', invoiceNumber: 'INV-OLD', snapshot: null, createdAt: new Date() },
    });
    const view: any = await h.service.findMyOrder('cust1', 'legacy-1');
    expect(view.orderNumber).toBe('ORD-OLD');
    expect('sourcePlatform' in view).toBe(false);
    expect(view.invoice).toEqual({ id: 'i', invoiceNumber: 'INV-OLD', createdAt: expect.any(Date) });
  });

  it('the admin list can isolate "unknown source" orders without mislabelling them', async () => {
    const h = buildHarness();
    await h.service.findAll({ sourcePlatform: 'UNKNOWN' });
    expect(h.prisma.order.findMany.mock.calls[0][0].where.sourcePlatform).toBeNull();
  });
});

describe('Admin list: platform filter + search + sort + pagination together (server-side)', () => {
  it('combines every filter, a whitelisted sort and pagination in one DB query', async () => {
    const h = buildHarness();
    await h.service.findAll({
      page: 3, limit: 25, search: 'daraz', sourcePlatform: 'WEBSITE' as any,
      status: OrderStatus.CONFIRMED, paymentStatus: PaymentStatus.UNPAID,
      dateFrom: '2026-10-01', sortBy: 'total', sortOrder: 'asc',
    });
    const a = h.prisma.order.findMany.mock.calls[0][0];
    expect(a.where.sourcePlatform).toBe('WEBSITE');
    expect(a.where.status).toBe(OrderStatus.CONFIRMED);
    expect(a.where.paymentStatus).toBe(PaymentStatus.UNPAID);
    expect(a.where.createdAt.gte).toBeInstanceOf(Date);
    expect(a.where.OR.some((c: any) => c.sourceName)).toBe(true); // search covers the platform name
    expect(a.skip).toBe(50);
    expect(a.take).toBe(25);
    expect(a.orderBy).toEqual([{ total: 'asc' }, { id: 'desc' }]);
    expect(h.prisma.order.count.mock.calls[0][0].where.sourcePlatform).toBe('WEBSITE'); // total uses same filters
  });

  it('ignores an unknown platform value and an arbitrary sort column', async () => {
    const h = buildHarness();
    await h.service.findAll({ sourcePlatform: 'DROP TABLE' as any, sortBy: 'customerPhone; --' as any });
    const a = h.prisma.order.findMany.mock.calls[0][0];
    expect(a.where.sourcePlatform).toBeUndefined();
    expect(a.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
  });
});

// ===========================================================================
// P1 — manual orders follow the normal lifecycle
// ===========================================================================
describe('Manual order lifecycle (initial status / payment)', () => {
  it('default initial status is PENDING with no invoice', async () => {
    const h = buildHarness();
    const order: any = await h.service.createAsAdmin(adminDto() as any, 'admin1');
    expect(order.status).toBe(OrderStatus.PENDING);
    expect(h.db.invoices).toHaveLength(0);
  });

  it('rejects an initial status beyond Confirmed (must use the validated transitions)', async () => {
    const h = buildHarness();
    for (const st of [OrderStatus.SHIPPED, OrderStatus.COMPLETED, OrderStatus.CANCELLED, OrderStatus.PROCESSING]) {
      await expect(h.service.createAsAdmin(adminDto({ initialStatus: st }) as any, 'admin1')).rejects.toThrow(/Pending or Confirmed/);
    }
    expect(h.db.orders).toHaveLength(0);
    expect(h.db.inventory.v1.quantity).toBe(10);
  });

  it('creating directly as CONFIRMED needs the same permission a status change to CONFIRMED needs', async () => {
    const h = buildHarness();
    h.permissions.userHasPermission.mockImplementation(async () => false);
    await expect(
      h.service.createAsAdmin(adminDto({ initialStatus: OrderStatus.CONFIRMED }) as any, 'staff1'),
    ).rejects.toThrow(/orders\.process/);
    expect(h.db.orders).toHaveLength(0);
    // PENDING needs nothing beyond orders.create (enforced by the route guard)
    await expect(h.service.createAsAdmin(adminDto() as any, 'staff1')).resolves.toBeDefined();
  });

  it('a manual order can be created already paid; order and payment record agree', async () => {
    const h = buildHarness();
    const order: any = await h.service.createAsAdmin(adminDto({ paymentStatus: PaymentStatus.PAID }) as any, 'admin1');
    expect(order.paymentStatus).toBe(PaymentStatus.PAID);
    expect(h.db.payments[0].status).toBe(PaymentStatus.PAID);
    expect(h.db.payments[0].gateway).toBe(COD_GATEWAY);
  });

  it('records the exact amount received when a manual order starts partially paid', async () => {
    const h = buildHarness();
    const order: any = await h.service.createAsAdmin(adminDto({
      paymentStatus: PaymentStatus.PARTIALLY_PAID,
      paymentAmount: 500,
    }) as any, 'admin1');
    expect(order.paymentStatus).toBe(PaymentStatus.PARTIALLY_PAID);
    expect(h.db.payments[0]).toMatchObject({
      status: PaymentStatus.PARTIALLY_PAID,
      amount: 500,
      gateway: COD_GATEWAY,
    });
    expect(Number(order.total) - Number(h.db.payments[0].amount)).toBeGreaterThan(0);
  });

  it('requires an exact positive amount for PARTIALLY_PAID', async () => {
    const h = buildHarness();
    await expect(h.service.createAsAdmin(adminDto({ paymentStatus: PaymentStatus.PARTIALLY_PAID }) as any, 'admin1'))
      .rejects.toThrow(/exact amount received/);
    await expect(h.service.createAsAdmin(adminDto({ paymentStatus: PaymentStatus.PARTIALLY_PAID, paymentAmount: 0 }) as any, 'admin1'))
      .rejects.toThrow(/exact amount received/);
    expect(h.db.orders).toHaveLength(0);
    expect(h.db.payments).toHaveLength(0);
  });

  it('rejects a partial amount greater than or equal to the server-computed order total', async () => {
    const h = buildHarness();
    await expect(h.service.createAsAdmin(adminDto({
      paymentStatus: PaymentStatus.PARTIALLY_PAID,
      paymentAmount: 2060,
    }) as any, 'admin1')).rejects.toThrow(/less than the order total/);
    expect(h.db.orders).toHaveLength(0);
    expect(h.db.payments).toHaveLength(0);
  });

  it('does not accept paymentAmount when the initial status is not PARTIALLY_PAID', async () => {
    const h = buildHarness();
    await expect(h.service.createAsAdmin(adminDto({ paymentAmount: 100 }) as any, 'admin1'))
      .rejects.toThrow(/only valid for PARTIALLY_PAID/);
    expect(h.db.orders).toHaveLength(0);
  });

  it.each([PaymentStatus.PAID, PaymentStatus.PARTIALLY_PAID])(
    'does not let orders.create alone record an initial %s payment status',
    async (paymentStatus) => {
      const h = buildHarness();
      h.permissions.userHasPermission.mockImplementation(async (_id: string, key: string) => key === 'orders.create');
      await expect(
        h.service.createAsAdmin(adminDto({ paymentStatus, ...(paymentStatus === PaymentStatus.PARTIALLY_PAID ? { paymentAmount: 500 } : {}) }) as any, 'staff1'),
      ).rejects.toThrow(/orders\.update.*orders\.deliver/);
      expect(h.db.orders).toHaveLength(0);
      expect(h.db.payments).toHaveLength(0);
      expect(h.db.inventory.v1.quantity).toBe(10);
    },
  );

  it.each(['orders.update', 'orders.deliver'])(
    'allows an initial paid status when the creator has %s',
    async (paymentPermission) => {
      const h = buildHarness();
      h.permissions.userHasPermission.mockImplementation(async (_id: string, key: string) => key === paymentPermission);
      const order: any = await h.service.createAsAdmin(adminDto({ paymentStatus: PaymentStatus.PAID }) as any, 'staff1');
      expect(order.paymentStatus).toBe(PaymentStatus.PAID);
      expect(h.db.payments[0].status).toBe(PaymentStatus.PAID);
    },
  );

  it('refunded/failed are not valid starting payment states', async () => {
    const h = buildHarness();
    await expect(h.service.createAsAdmin(adminDto({ paymentStatus: PaymentStatus.REFUNDED }) as any, 'admin1')).rejects.toThrow(/payment status/);
  });

  it('manual orders deduct stock and write the ledger exactly like storefront orders', async () => {
    const h = buildHarness();
    await h.service.createAsAdmin(adminDto() as any, 'admin1');
    expect(h.db.inventory.v1.quantity).toBe(8);
    expect(h.db.ledger[0]).toMatchObject({ type: 'OUT', quantity: -2 });
  });

  it('the preview reports the same initial status / payment it will create', async () => {
    const h = buildHarness();
    const p: any = await h.service.previewAsAdmin(adminDto({ initialStatus: OrderStatus.CONFIRMED }) as any, 'admin1');
    expect(p).toMatchObject({ initialStatus: 'CONFIRMED', paymentStatus: 'UNPAID', source: { sourcePlatform: 'BIKUBUY' } });
    expect(h.db.orders).toHaveLength(0);
    expect(h.db.invoices).toHaveLength(0);
  });

  it('audit log records the source and initial status of a manual order', async () => {
    const h = buildHarness();
    await h.service.createAsAdmin(adminDto({ sourcePlatform: 'WHATSAPP', initialStatus: OrderStatus.CONFIRMED }) as any, 'admin1');
    expect(h.auditLog.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'order.create_manual',
        after: expect.objectContaining({ status: 'CONFIRMED', sourcePlatform: 'WHATSAPP' }),
      }),
    );
  });
});

// ===========================================================================
// P1 — invoice lifecycle
// ===========================================================================
describe('Invoice is issued at confirmation (once)', () => {
  async function placed(h: ReturnType<typeof buildHarness>) {
    return (await h.service.create(baseDto() as any, 'cust1')) as any;
  }

  it('a PENDING order has no invoice', async () => {
    const h = buildHarness();
    await placed(h);
    expect(h.db.invoices).toHaveLength(0);
  });

  it('CONFIRMED creates exactly one invoice, in the same transaction, with a frozen snapshot', async () => {
    const h = buildHarness();
    const order = await placed(h);
    await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1');
    expect(h.db.invoices).toHaveLength(1);
    const inv = h.db.invoices[0];
    expect(inv.orderId).toBe(order.id);
    expect(inv.invoiceNumber).toMatch(/^INV-\d{6}-[A-Z0-9]+$/);
    expect(inv.snapshot).toMatchObject({
      version: 1, customerName: 'Rahim Ahmed', subtotal: 2000, deliveryCharge: 60, platformFee: 20, total: 2080,
      items: [expect.objectContaining({ productNameSnapshot: 'Helmet', quantity: 2, lineTotal: 2000 })],
    });
  });

  it('repeating the confirmation does not create another invoice', async () => {
    const h = buildHarness();
    const order = await placed(h);
    await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1');
    await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1');
    expect(h.db.invoices).toHaveLength(1);
  });

  it('a concurrent confirmation that loses the race fails cleanly and leaves one invoice', async () => {
    const h = buildHarness();
    const order = await placed(h);
    const row = h.db.orders[0];
    const realFindFirst = h.prisma.order.findFirst;
    h.prisma.order.findFirst = jest.fn(async (args: any) => {
      const found = await realFindFirst(args);
      const stale = { ...found };
      row.status = OrderStatus.CONFIRMED; // the other request already won
      h.db.invoices.push({ id: 'inv-winner', orderId: order.id, invoiceNumber: 'INV-WIN' });
      return stale;
    });
    await expect(h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1')).rejects.toThrow(ConflictException);
    expect(h.db.invoices).toHaveLength(1);
    expect(h.db.invoices[0].invoiceNumber).toBe('INV-WIN');
  });

  it('later status changes reuse the same invoice (number unchanged, none added)', async () => {
    const h = buildHarness();
    const order = await placed(h);
    await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1');
    const number = h.db.invoices[0].invoiceNumber;
    for (const s of [OrderStatus.PROCESSING, OrderStatus.READY_TO_SHIP, OrderStatus.SHIPPED, OrderStatus.COMPLETED]) {
      await h.service.updateStatus(order.id, s, 'admin1');
    }
    expect(h.db.invoices).toHaveLength(1);
    expect(h.db.invoices[0].invoiceNumber).toBe(number);
  });

  it('cancelling keeps the issued invoice untouched (no delete, no new one)', async () => {
    const h = buildHarness();
    const order = await placed(h);
    await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1');
    await h.service.updateStatus(order.id, OrderStatus.CANCELLED, 'admin1');
    expect(h.db.invoices).toHaveLength(1);
  });

  it('cancelling a never-confirmed order does not conjure an invoice', async () => {
    const h = buildHarness();
    const order = await placed(h);
    await h.service.updateStatus(order.id, OrderStatus.CANCELLED, 'admin1');
    expect(h.db.invoices).toHaveLength(0);
  });

  it('an order created directly as CONFIRMED gets its invoice atomically with the order', async () => {
    const h = buildHarness();
    const order: any = await h.service.createAsAdmin(adminDto({ initialStatus: OrderStatus.CONFIRMED }) as any, 'admin1');
    expect(order.status).toBe(OrderStatus.CONFIRMED);
    expect(h.db.invoices).toHaveLength(1);
    expect(h.db.invoices[0].orderId).toBe(order.id);
    // and confirming it again later does not add another
    await h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1');
    expect(h.db.invoices).toHaveLength(1);
  });

  it('if the invoice cannot be created, the status change rolls back (no "confirmed without invoice")', async () => {
    const h = buildHarness();
    const order = await placed(h);
    h.failInvoice();
    await expect(h.service.updateStatus(order.id, OrderStatus.CONFIRMED, 'admin1')).rejects.toThrow(/simulated invoice failure/);
    expect(h.db.orders[0].status).toBe(OrderStatus.PENDING);
    expect(h.db.invoices).toHaveLength(0);
  });

  it('if the invoice cannot be created for a direct-CONFIRMED manual order, the whole order (and stock) rolls back', async () => {
    const h = buildHarness();
    h.failInvoice();
    await expect(
      h.service.createAsAdmin(adminDto({ initialStatus: OrderStatus.CONFIRMED }) as any, 'admin1'),
    ).rejects.toThrow(/simulated invoice failure/);
    expect(h.db.orders).toHaveLength(0);
    expect(h.db.inventory.v1.quantity).toBe(10);
    expect(h.db.payments).toHaveLength(0);
  });

  it('an order already past confirmation with no invoice (legacy) gets one on its next move', async () => {
    const h = buildHarness();
    const order = await placed(h);
    h.db.orders[0].status = OrderStatus.PROCESSING; // legacy: confirmed before this release
    await h.service.updateStatus(order.id, OrderStatus.READY_TO_SHIP, 'admin1');
    expect(h.db.invoices).toHaveLength(1);
  });
});

describe('Customer status timeline', () => {
  it('lists real status events with timestamps only, ownership-checked', async () => {
    const h = buildHarness();
    const order: any = await h.service.create(baseDto() as any, 'cust1');
    const placedAt = h.db.orders[0].createdAt ?? new Date();
    h.prisma.order.findFirst = jest.fn(async ({ where }: any) =>
      where.customerId === 'cust1' && where.id === order.id ? { id: order.id, createdAt: placedAt, status: 'CONFIRMED' } : null);
    const t1 = new Date('2026-10-20T10:00:00Z');
    h.prisma.auditLog.findMany = jest.fn(async () => [
      { action: 'order.status_change', after: { status: 'CONFIRMED' }, createdAt: t1 },
    ]);
    const tl: any = await h.service.getMyTimeline('cust1', order.id);
    expect(tl.currentStatus).toBe('CONFIRMED');
    expect(tl.events.map((e: any) => e.status)).toEqual(['PENDING', 'CONFIRMED']);
    expect(Object.keys(tl.events[1]).sort()).toEqual(['at', 'status']); // no actor / admin data
    await expect(h.service.getMyTimeline('cust2', order.id)).rejects.toThrow(NotFoundException);
  });
});

// ---------------------------------------------------------------------------
// Phase 1 — platform fee, delivery-charge preview/final parity, campaign cap
// ---------------------------------------------------------------------------
const orderFields = (o: any) => ({
  subtotal: Number(o.subtotal),
  discountAmount: Number(o.discountAmount),
  deliveryCharge: Number(o.deliveryCharge),
  platformFee: Number(o.platformFee),
  total: Number(o.total),
});
const quoteFieldsFromOrder = (value: unknown) => {
  const order = value as {
    subtotal: unknown;
    discountAmount: unknown;
    deliveryCharge: unknown;
    platformFee: unknown;
    feeKind?: string;
    total: unknown;
    deliveryZoneNameSnapshot?: string | null;
    shippingAddressSnapshot?: { divisionId?: string; districtId?: string; thanaId?: string } | null;
  };
  const isCod = order.feeKind === 'COD';
  return {
    subtotal: Number(order.subtotal),
    discountAmount: Number(order.discountAmount),
    deliveryCharge: Number(order.deliveryCharge),
    platformFee: isCod ? 0 : Number(order.platformFee),
    codFee: isCod ? Number(order.platformFee) : 0,
    codDeliveryCategory: classifyCodDeliveryCategory(order.shippingAddressSnapshot ?? {
      divisionId: 'dhaka-division', districtId: 'dhaka', thanaId: 'dhaka.dhanmondi',
    }),
    total: Number(order.total),
    deliveryZoneName: order.deliveryZoneNameSnapshot ?? null,
  };
};
const quoteDto = (over: any = {}) => {
  const { items, deliveryZoneId, couponCode, address } = baseDto(over) as any;
  return {
    items,
    deliveryZoneId,
    address: address ?? { divisionId: 'dhaka-division', districtId: 'dhaka', thanaId: 'dhaka.dhanmondi' },
    ...(couponCode && { couponCode }),
  };
};

describe('COD fee (1% of the product price, once per order; replaces the Platform Fee)', () => {
  it('is 1% of the product price, charged exactly once on a multi-item order — stored, in the total and in the payment amount', async () => {
    const h = buildHarness();
    const order: any = await h.service.create(
      baseDto({
        items: [
          { productId: 'p1', productVariationId: 'v1', quantity: 3 },
          { productId: 'p2', productVariationId: 'v2', quantity: 2 },
        ],
      }) as any,
    );
    // 3 x 1000 + 2 x 450 = 3900; weight 3 + 1 = 4kg, base charge 60 (no extra tier); fee = 1% of 3900 = 39
    expect(order.platformFee).toBe(39); // not per item
    expect(order.feeKind).toBe('COD');
    expect(order.total).toBe(3900 + 60 + 39);
    expect(h.db.orders[0].platformFee).toBe(39);
    expect(h.db.payments[0].amount).toBe(3999);
  });

  it('is based on the product price BEFORE the coupon and is never reduced by it', async () => {
    const h = buildHarness();
    const order: any = await h.service.create(baseDto({ couponCode: 'SAVE10' }) as any);
    expect(orderFields(order)).toEqual({
      subtotal: 2000, discountAmount: 200, deliveryCharge: 60, platformFee: 20, total: 1880,
    });
  });

  it('Buy Now (one line, one unit) pays the fee once, rounded to a whole taka like cart checkout', async () => {
    const h = buildHarness();
    const order: any = await h.service.create(
      baseDto({ items: [{ productId: 'p2', productVariationId: 'v2', quantity: 1 }] }) as any,
    );
    expect(order.platformFee).toBe(5);
    expect(order.total).toBe(450 + 60 + 5);
  });

  it('ignores the legacy platform_fee setting and any client-supplied fee', async () => {
    const h = buildHarness();
    h.db.platformFeeSetting = { enabled: true, amount: 99 };
    const order: any = await h.service.create(
      baseDto({ platformFee: 0, codFee: 0, feeKind: 'PLATFORM', total: 1 }) as any,
    );
    expect(order.platformFee).toBe(20);
    expect(order.feeKind).toBe('COD');
    expect(order.total).toBe(2000 + 60 + 20);
  });

  it('is snapshotted on the order', async () => {
    const h = buildHarness();
    const first: any = await h.service.create(baseDto() as any);
    expect(first.platformFee).toBe(20);
    expect(h.db.orders[0].platformFee).toBe(20);
    expect(h.db.orders[0].feeKind).toBe('COD');
  });

  it('is not charged on admin-created orders (unchanged) — real order and preview agree', async () => {
    const h = buildHarness();
    const preview: any = await h.service.previewAsAdmin(adminDto() as any, 'admin1');
    const order: any = await h.service.createAsAdmin(adminDto() as any, 'admin1');
    expect(preview.platformFee).toBe(0);
    expect(order.platformFee).toBe(0);
    expect(order.feeKind).toBe('PLATFORM');
    expect(order.total).toBe(2060);
    expect(preview.total).toBe(2060);
  });

  it('the quote shows the COD fee, no Platform Fee, and the same total the order stores', async () => {
    const h = buildHarness();
    const address = { divisionId: 'dhaka-division', districtId: 'dhaka', thanaId: 'dhaka.dhanmondi' };
    const quote: any = await h.service.quote(quoteDto({ address }) as any);
    const order: any = await h.service.create(baseDto({ address, codDeliveryCategory: 'OUTSIDE_DHAKA', codFee: 0, platformFee: 0 }) as any);
    expect(quote.codFee).toBe(20);
    expect(quote.platformFee).toBe(0);
    expect(quote.codDeliveryCategory).toBe('INSIDE_DHAKA');
    expect(quote.total).toBe(Number(order.total));
    expect(quote.codFee).toBe(Number(order.platformFee));
    expect(h.db.orders[0].shippingAddressSnapshot).toMatchObject({ divisionId: address.divisionId, districtId: address.districtId, thanaId: address.thanaId });
  });

  it('classifies every supported delivery address server-side and keeps the fee rate identical across categories', async () => {
    const outside = [
      'dhaka.nawabganj', 'dhaka.dohar', 'dhaka.savar', 'dhaka.keraniganj', 'dhaka.dhamrai',
    ];
    for (const thanaId of outside) {
      const h = buildHarness();
      h.db.zones.outside = {
        id: 'outside', zoneName: 'Outside Dhaka', isActive: true, isDhaka: false,
        charge: 80, additionalCharge: 0, baseWeight: 1, additionalWeightUnit: 1,
      };
      const quote: any = await h.service.quote({ ...quoteDto({
        address: { divisionId: 'dhaka-division', districtId: 'dhaka', thanaId },
      }), codDeliveryCategory: 'INSIDE_DHAKA', codFee: 999 } as any);
      expect(quote.codDeliveryCategory).toBe('OUTSIDE_DHAKA');
      expect(quote.deliveryZoneName).toBe('Outside Dhaka');
      expect(quote.codFee).toBe(20);
    }
    const h = buildHarness();
    h.db.zones.outside = {
      id: 'outside', zoneName: 'Outside Dhaka', isActive: true, isDhaka: false,
      charge: 80, additionalCharge: 0, baseWeight: 1, additionalWeightUnit: 1,
    };
    const outsideDistrict: any = await h.service.quote(quoteDto({
      address: { divisionId: 'sylhet-division', districtId: 'sylhet', thanaId: 'sylhet.sylhet-sadar' },
    }) as any);
    expect(outsideDistrict.codDeliveryCategory).toBe('OUTSIDE_DHAKA');
    expect(outsideDistrict.deliveryZoneName).toBe('Outside Dhaka');
    expect(outsideDistrict.codFee).toBe(20);
  });

  it('rejects an incomplete or mismatched structured location for a quote before pricing', async () => {
    const h = buildHarness();
    await expect(h.service.quote({ ...quoteDto(), address: undefined } as any)).rejects.toBeDefined();
    await expect(h.service.quote(quoteDto({ address: { divisionId: 'dhaka-division', districtId: 'gazipur', thanaId: 'dhaka.dhanmondi' } }) as any)).rejects.toBeDefined();
  });
});

describe('Delivery charge — checkout preview (quote) and final order use one calculation', () => {
  const expectParity = async (h: ReturnType<typeof buildHarness>, over: any = {}) => {
    const quote: any = await h.service.quote(quoteDto(over) as any);
    const order: any = await h.service.create({ ...baseDto(over), address: quoteDto(over).address } as any, undefined, { requireDeliveryLocation: true });
    expect(quote).toEqual(quoteFieldsFromOrder(order));
    return { quote, order };
  };

  it('plain zone charge (weight at the base-weight boundary stays at the base charge)', async () => {
    const h = buildHarness();
    // 1 x v1 = exactly 1kg = baseWeight
    const { order } = await expectParity(h, { items: [{ productId: 'p1', productVariationId: 'v1', quantity: 1 }] });
    expect(order.deliveryCharge).toBe(60);
  });

  it('weight tiers: weight above the base weight is billed per started extra unit, identically in both', async () => {
    const h = buildHarness();
    Object.assign(h.db.zones.dhaka, { additionalCharge: 15, baseWeight: 1, additionalWeightUnit: 1 });
    // 3 x 1kg = 3kg -> 60 + ceil(2/1) * 15
    const { order } = await expectParity(h, { items: [{ productId: 'p1', productVariationId: 'v1', quantity: 3 }] });
    expect(order.deliveryCharge).toBe(90);
  });

  it('quantity changes change the charge the same way in preview and order', async () => {
    const h = buildHarness();
    Object.assign(h.db.zones.dhaka, { additionalCharge: 15 });
    const q1: any = await h.service.quote(quoteDto({ items: [{ productId: 'p1', productVariationId: 'v1', quantity: 1 }] }) as any);
    const q4: any = await h.service.quote(quoteDto({ items: [{ productId: 'p1', productVariationId: 'v1', quantity: 4 }] }) as any);
    expect(q1.deliveryCharge).toBe(60);
    expect(q4.deliveryCharge).toBe(60 + 3 * 15);
  });

  it.each([
    ['null weight', null],
    ['non-numeric weight', 'abc'],
    ['negative weight', -2],
    ['missing weight', undefined],
  ])('%s counts as 0kg: base charge, finite total, preview == order', async (_n, weight) => {
    const h = buildHarness();
    h.db.variations.v1.weight = weight;
    Object.assign(h.db.zones.dhaka, { additionalCharge: 15 });
    const { order } = await expectParity(h, { items: [{ productId: 'p1', productVariationId: 'v1', quantity: 5 }] });
    expect(order.deliveryCharge).toBe(60);
    expect(Number.isFinite(Number(order.total))).toBe(true);
  });

  describe('admin rules', () => {
    it('MIN_ORDER_AMOUNT rule applies in the preview exactly as in the order (subtotal before coupon)', async () => {
      const h = buildHarness();
      h.db.rules = [
        { priority: 0, conditionType: 'MIN_ORDER_AMOUNT', conditionParams: { amount: 2000 }, actionType: 'FREE_DELIVERY', actionParams: {} },
      ];
      // 2000 meets the minimum (boundary is inclusive); a coupon discount must not push it under.
      const { order } = await expectParity(h, { couponCode: 'SAVE10' });
      expect(order.deliveryCharge).toBe(0);
    });

    it('MIN_ORDER_AMOUNT: one taka under the minimum does not match', async () => {
      const h = buildHarness();
      h.db.rules = [
        { priority: 0, conditionType: 'MIN_ORDER_AMOUNT', conditionParams: { amount: 2001 }, actionType: 'FREE_DELIVERY', actionParams: {} },
      ];
      const { order } = await expectParity(h);
      expect(order.deliveryCharge).toBe(60);
    });

    it('MIN_QUANTITY rule: total quantity across lines, identical in preview and order', async () => {
      const h = buildHarness();
      h.db.rules = [
        { priority: 0, conditionType: 'MIN_QUANTITY', conditionParams: { quantity: 3 }, actionType: 'FLAT_OVERRIDE', actionParams: { amount: 20 } },
      ];
      const two = await expectParity(h, { items: [{ productId: 'p1', productVariationId: 'v1', quantity: 2 }] });
      expect(two.order.deliveryCharge).toBe(60);
      const three = await expectParity(h, {
        customerPhone: '01788888888',
        items: [
          { productId: 'p1', productVariationId: 'v1', quantity: 1 },
          { productId: 'p2', productVariationId: 'v2', quantity: 2 },
        ],
      });
      expect(three.order.deliveryCharge).toBe(20);
    });

    it('ZONE rule and priority order are honoured the same way', async () => {
      const h = buildHarness();
      h.db.rules = [
        { priority: 0, conditionType: 'ZONE', conditionParams: { zoneId: 'dhaka' }, actionType: 'FLAT_DISCOUNT', actionParams: { amount: 25 } },
        { priority: 1, conditionType: 'MIN_ORDER_AMOUNT', conditionParams: { amount: 1 }, actionType: 'FREE_DELIVERY', actionParams: {} },
      ];
      const { order } = await expectParity(h);
      expect(order.deliveryCharge).toBe(35); // first matching rule wins, rules do not stack
    });
  });

  it('delivery coupon (applied last) is previewed and charged identically, Dhaka vs outside', async () => {
    const h = buildHarness();
    h.db.coupons.FREEDEL = {
      id: 'c9', code: 'FREEDEL', isActive: true, startsAt: null, expiresAt: null, maxUses: null,
      usedCount: 0, minOrderValue: null, phoneNumber: null, discountScope: 'DELIVERY',
      discountType: 'PERCENTAGE', discountValue: 100, outsideZoneDiscountValue: 50,
    };
    h.db.zones.sylhet = {
      id: 'sylhet', zoneName: 'Sylhet', isActive: true, isDhaka: false,
      charge: 120, additionalCharge: 0, baseWeight: 1, additionalWeightUnit: 1,
    };
    const dhaka = await expectParity(h, { couponCode: 'FREEDEL' });
    expect(dhaka.order.deliveryCharge).toBe(0);
    const outside = await expectParity(h, {
      couponCode: 'FREEDEL', deliveryZoneId: 'sylhet', customerPhone: '01766666666',
      address: { divisionId: 'sylhet-division', districtId: 'sylhet', thanaId: 'sylhet.sylhet-sadar' },
    });
    expect(outside.order.deliveryCharge).toBe(60); // 50% of 120
    expect(outside.order.discountAmount).toBe(0); // a delivery coupon never discounts the subtotal
  });

  it('the quote persists nothing and takes no locks or coupon claims', async () => {
    const h = buildHarness();
    await h.service.quote(quoteDto({ couponCode: 'LAST1' }) as any);
    expect(h.db.orders).toHaveLength(0);
    expect(h.db.payments).toHaveLength(0);
    expect(h.db.ledger).toHaveLength(0);
    expect(h.db.inventory.v1.quantity).toBe(10);
    expect(h.db.coupons.LAST1.usedCount).toBe(0);
    expect(h.db.locks).toHaveLength(0);
    expect(h.redis.tryLock).not.toHaveBeenCalled();
    expect(h.emailQueue.add).not.toHaveBeenCalled();
  });

  it('the quote returns totals only — no per-line stock figures reach the storefront', async () => {
    const h = buildHarness();
    const quote: any = await h.service.quote(quoteDto() as any);
    expect(Object.keys(quote).sort()).toEqual(
      ['codDeliveryCategory', 'codFee', 'deliveryCharge', 'deliveryZoneName', 'discountAmount', 'platformFee', 'subtotal', 'total'],
    );
  });

  it('the quote is not subject to the duplicate-order guards (it places nothing)', async () => {
    const h = buildHarness();
    // A recent identical order exists: placing it again is refused, previewing is fine.
    h.prisma.order.findMany = jest.fn(async () => [
      { items: [{ productId: 'p1', productVariationId: 'v1', quantity: 2 }] },
    ]);
    await expect(h.service.create(baseDto() as any)).rejects.toThrow(/already been placed/);
    await expect(h.service.quote(quoteDto() as any)).resolves.toMatchObject({ total: 2080 });
  });

  it.each([
    ['an unknown product', { items: [{ productId: 'nope', quantity: 1 }] }, /not found/],
    ['an unknown coupon', { couponCode: 'NOPE' }, /Invalid or inactive coupon/],
  ])('the quote rejects %s like the order does', async (_n, over, message) => {
    const h = buildHarness();
    await expect(h.service.quote(quoteDto(over) as any)).rejects.toThrow(message as RegExp);
    await expect(h.service.create({ ...baseDto(over), address: quoteDto(over).address } as any, undefined, { requireDeliveryLocation: true })).rejects.toThrow(message as RegExp);
  });

  it('storefront delivery area is derived from the validated address; a submitted inactive outside zone cannot override Dhaka', async () => {
    const h = buildHarness();
    const quote: any = await h.service.quote(quoteDto({ deliveryZoneId: 'off' }) as any);
    const selectedOff = { deliveryZoneId: 'off' };
    const order: any = await h.service.create({ ...baseDto(selectedOff), address: quoteDto(selectedOff).address } as any, undefined, { requireDeliveryLocation: true });
    expect(quote.deliveryZoneName).toBe('Dhaka');
    expect(order.deliveryZoneId).toBe('dhaka');
    expect(order.deliveryZoneNameSnapshot).toBe('Dhaka');
  });

  it('stock changing between the preview and the order: both reject the same way, neither consumes stock', async () => {
    const h = buildHarness();
    await expect(h.service.quote(quoteDto() as any)).resolves.toMatchObject({ total: 2080 });
    h.db.inventory.v1.quantity = 1; // someone else bought most of it meanwhile
    await expect(h.service.quote(quoteDto() as any)).rejects.toThrow(/Insufficient stock for "Helmet" \(available: 1\)/);
    await expect(h.service.create({ ...baseDto(), address: quoteDto().address } as any, undefined, { requireDeliveryLocation: true })).rejects.toThrow(/Insufficient stock for "Helmet" \(available: 1\)/);
    expect(h.db.inventory.v1.quantity).toBe(1);
    expect(h.db.orders).toHaveLength(0);
  });

  it('repeated previews are idempotent and a preview never blocks the real submission', async () => {
    const h = buildHarness();
    const a: any = await h.service.quote(quoteDto() as any);
    const b: any = await h.service.quote(quoteDto() as any);
    const c: any = await h.service.quote(quoteDto() as any);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    await expect(h.service.create({ ...baseDto(), address: quoteDto().address } as any, undefined, { requireDeliveryLocation: true })).resolves.toMatchObject({ total: a.total });
    expect(h.db.orders).toHaveLength(1);
    expect(h.db.inventory.v1.quantity).toBe(8); // only the real order took stock
  });

  it('Buy Now (single line) and cart checkout with the same single line are priced identically', async () => {
    const h = buildHarness();
    const buyNowLine = [{ productId: 'p2', productVariationId: 'v2', quantity: 1 }];
    const quote: any = await h.service.quote(quoteDto({ items: buyNowLine }) as any);
    const cartOver = { items: buyNowLine };
    const cartOrder: any = await h.service.create({ ...baseDto(cartOver), address: quoteDto(cartOver).address } as any, undefined, { requireDeliveryLocation: true });
    expect(quote).toEqual({
      ...orderFields(cartOrder),
      platformFee: 0, // MP11: the quote never reports a Platform Fee; the order's fee slot holds the COD fee
      codFee: Number(cartOrder.platformFee),
      codDeliveryCategory: 'INSIDE_DHAKA',
      deliveryZoneName: cartOrder.deliveryZoneNameSnapshot,
    });
    expect(quote.codFee).toBe(5);
  });

  it('checkout fails closed when its address category has no active delivery area', async () => {
    const h = buildHarness();
    h.db.zones = {};
    await expect(h.service.quote(quoteDto({ deliveryZoneId: undefined }) as any)).rejects.toThrow(/No active Inside Dhaka delivery zone/);
    const noZone = { deliveryZoneId: undefined };
    await expect(h.service.create({ ...baseDto(noZone), address: quoteDto().address } as any, undefined, { requireDeliveryLocation: true })).rejects.toThrow(/No active Inside Dhaka delivery zone/);
  });

  it('a phone-bound coupon: the quote has no phone yet, the real order still enforces it', async () => {
    const h = buildHarness();
    h.db.coupons.MINE = {
      id: 'c8', code: 'MINE', isActive: true, startsAt: null, expiresAt: null, maxUses: null,
      usedCount: 0, minOrderValue: null, phoneNumber: '01700000000', discountScope: 'ORDER',
      discountType: 'FLAT', discountValue: 100, outsideZoneDiscountValue: null,
    };
    await expect(h.service.quote(quoteDto({ couponCode: 'MINE' }) as any)).resolves.toMatchObject({ discountAmount: 100 });
    await expect(h.service.create(baseDto({ couponCode: 'MINE' }) as any)).rejects.toThrow(/not valid for this phone number/);
  });
});

describe('Campaign stock limit — enforced under a per-campaign lock', () => {
  const capped = (h: ReturnType<typeof buildHarness>, productId: string, campaignId: string, limit: number, price = 400) => {
    h.db.products[productId].campaigns = [{ campaignId, campaignPrice: price, campaignStockLimit: limit }];
  };
  const addVariation = (h: ReturnType<typeof buildHarness>) => {
    h.db.variations.v1b = { id: 'v1b', productId: 'p1', sku: 'HEL-2', price: 1100, salePrice: null, weight: 1 };
    h.db.inventory.v1b = { id: 'inv1b', productVariationId: 'v1b', quantity: 10 };
  };
  const line = (productId: string, productVariationId: string, quantity: number) => ({ productId, productVariationId, quantity });

  it('takes a transaction-scoped lock for the (campaign, product) BEFORE it counts what has sold', async () => {
    const h = buildHarness();
    capped(h, 'p1', 'camp1', 5);
    const order: any = await h.service.create(baseDto({ items: [line('p1', 'v1', 2)] }) as any);
    expect(order.items[0]).toMatchObject({ unitPrice: 400, quantity: 2, campaignId: 'camp1' });
    expect(h.db.locks).toEqual(['campaign-stock:camp1:p1']);
  });

  it('rejects once the units already sold plus this order exceed the cap, and rolls everything back', async () => {
    const h = buildHarness();
    capped(h, 'p1', 'camp1', 5);
    h.db.campaignSold = 4;
    await expect(h.service.create(baseDto({ items: [line('p1', 'v1', 2)] }) as any)).rejects.toThrow(/Only 1 unit\(s\) of "Helmet" remain in this campaign/);
    expect(h.db.orders).toHaveLength(0);
    expect(h.db.inventory.v1.quantity).toBe(10);
  });

  it('allows an order that exactly fills the cap', async () => {
    const h = buildHarness();
    capped(h, 'p1', 'camp1', 5);
    h.db.campaignSold = 3;
    await expect(h.service.create(baseDto({ items: [line('p1', 'v1', 2)] }) as any)).resolves.toBeTruthy();
  });

  it('counts the SAME product across several lines of one order (variations cannot split past the cap)', async () => {
    const h = buildHarness();
    addVariation(h);
    capped(h, 'p1', 'camp1', 5);
    // 3 + 3 = 6 > 5 although each line alone is within the cap
    await expect(
      h.service.create(baseDto({ items: [line('p1', 'v1', 3), line('p1', 'v1b', 3)] }) as any),
    ).rejects.toThrow(/Only 5 unit\(s\) of "Helmet" remain in this campaign/);
    expect(h.db.orders).toHaveLength(0);
    // and one lock for the pair, not one per line
    const ok: any = await h.service.create(baseDto({ items: [line('p1', 'v1', 2), line('p1', 'v1b', 3)] }) as any);
    expect(ok.items).toHaveLength(2);
    expect(h.db.locks).toEqual(['campaign-stock:camp1:p1']);
  });

  it('locks several capped products in a fixed (sorted) order whatever order the cart lists them — no deadlocks', async () => {
    const h = buildHarness();
    capped(h, 'p1', 'camp1', 50);
    capped(h, 'p2', 'camp2', 50, 300);
    await h.service.create(baseDto({ items: [line('p2', 'v2', 1), line('p1', 'v1', 1)] }) as any);
    await h.service.create(baseDto({ customerPhone: '01755555555', items: [line('p1', 'v1', 1), line('p2', 'v2', 1)] }) as any);
    expect(h.db.locks).toEqual([
      'campaign-stock:camp1:p1', 'campaign-stock:camp2:p2',
      'campaign-stock:camp1:p1', 'campaign-stock:camp2:p2',
    ]);
  });

  it('orders without a capped campaign take no lock', async () => {
    const h = buildHarness();
    await h.service.create(baseDto() as any);
    expect(h.db.locks).toHaveLength(0);
  });

  it('a preview still enforces the cap but takes no lock', async () => {
    const h = buildHarness();
    capped(h, 'p1', 'camp1', 5);
    h.db.campaignSold = 5;
    await expect(h.service.quote(quoteDto({ items: [line('p1', 'v1', 1)] }) as any)).rejects.toThrow(/Only 0 unit\(s\)/);
    expect(h.db.locks).toHaveLength(0);
  });
});

describe('Order offer price snapshots', () => {
  it('stores the applied campaign, original price, offer base, and discount totals from the winning price', async () => {
    const h = buildHarness();
    h.db.variations.v1.salePrice = 900;
    h.db.products.p1.campaigns = [{
      campaignId: 'camp-lowest', campaignPrice: 700, campaignStockLimit: null,
      campaign: { name: 'Lowest offer' },
    }];
    const order: any = await h.service.create(baseDto({ items: [{ productId: 'p1', productVariationId: 'v1', quantity: 1 }] }) as any);
    expect(order.items[0]).toMatchObject({
      unitPrice: 700,
      listPriceSnapshot: 1000,
      discountAmountSnapshot: 300,
      promotionTypeSnapshot: 'campaign',
      promotionNameSnapshot: 'Lowest offer',
      promotionBasePriceSnapshot: 900,
      promotionDiscountAmountSnapshot: 200,
    });
  });
});

describe('Delivery weight-band tariff — preview (quote) and final order', () => {
  // TEST rates only: first 500 g = 50, next 500 g = +20, each additional 1,000 g = +30.
  const banded = (h: ReturnType<typeof buildHarness>, over: any = {}) => {
    Object.assign(h.db.zones.dhaka, {
      useWeightBands: true, bandFirstCharge: 50, bandSecondCharge: 20, bandExtraCharge: 30, charge: 50, ...over,
    });
  };
  const line = (productId: string, productVariationId: string, quantity: number) => ({ productId, productVariationId, quantity });
  const parity = async (h: ReturnType<typeof buildHarness>, over: any = {}) => {
    const quote: any = await h.service.quote(quoteDto(over) as any);
    const order: any = await h.service.create(baseDto(over) as any);
    expect(quote).toEqual(quoteFieldsFromOrder(order));
    // the displayed charge is exactly the stored one
    expect(quote.deliveryCharge).toBe(Number(h.db.orders[h.db.orders.length - 1].deliveryCharge));
    return order;
  };

  it.each([
    // v2 weighs 0.5 kg, v1 weighs 1 kg
    ['0.5 kg (one v2): first band only', [['p2', 'v2', 1]], 50],
    ['1.0 kg (two v2): first + second', [['p2', 'v2', 2]], 70],
    ['1.5 kg (three v2): + one started extra 1,000 g', [['p2', 'v2', 3]], 100],
    ['2.0 kg (two v1): still one extra', [['p1', 'v1', 2]], 100],
    ['2.5 kg (v1 x2 + v2): two extras', [['p1', 'v1', 2], ['p2', 'v2', 1]], 130],
  ])('%s — preview == stored', async (_n, lines, expected) => {
    const h = buildHarness();
    banded(h);
    const order = await parity(h, { items: (lines as any[]).map((l) => line(l[0], l[1], l[2])) });
    expect(order.deliveryCharge).toBe(expected);
    expect(order.platformFee).toBe(computeCodFee(Number(order.subtotal)));
    expect(order.total).toBe(Number(order.subtotal) + expected + Number(order.platformFee));
  });

  it('multiple products and quantities add their weights before banding', async () => {
    const h = buildHarness();
    banded(h);
    // 3 x 1kg + 4 x 0.5kg = 5 kg -> 50 + 20 + 4 x 30
    const order = await parity(h, { items: [line('p1', 'v1', 3), line('p2', 'v2', 4)] });
    expect(order.deliveryCharge).toBe(190);
  });

  it('missing / invalid weights count as 0 kg (first band), preview == order', async () => {
    for (const weight of [null, undefined, 'abc', -3]) {
      const h = buildHarness();
      banded(h);
      h.db.variations.v1.weight = weight;
      const order = await parity(h, { items: [line('p1', 'v1', 5)] });
      expect(order.deliveryCharge).toBe(50);
    }
  });

  it('zones differ: each zone uses its own band rates; an inactive zone is refused by both', async () => {
    const h = buildHarness();
    banded(h);
    h.db.zones.ctg = {
      id: 'ctg', zoneName: 'Chattogram', isActive: true, isDhaka: false, charge: 110, additionalCharge: 0,
      baseWeight: 1, additionalWeightUnit: 1,
      useWeightBands: true, bandFirstCharge: 110, bandSecondCharge: 25, bandExtraCharge: 40,
    };
    const items = [line('p1', 'v1', 1), line('p2', 'v2', 1)]; // 1.5 kg
    const inside = await parity(h, { items });
    expect(inside.deliveryCharge).toBe(100);
    const outside = await parity(h, {
      items, deliveryZoneId: 'ctg', customerPhone: '01744444444',
      address: { divisionId: 'sylhet-division', districtId: 'sylhet', thanaId: 'sylhet.sylhet-sadar' },
    });
    expect(outside.deliveryCharge).toBe(110 + 25 + 40);
    h.db.zones.dhaka.isActive = false;
    await expect(h.service.quote(quoteDto() as any)).rejects.toThrow(/No active Inside Dhaka delivery zone/);
    await expect(h.service.create({ ...baseDto(), address: quoteDto().address } as any, undefined, { requireDeliveryLocation: true })).rejects.toThrow(/No active Inside Dhaka delivery zone/);
  });

  it('a legacy zone (bands off) is untouched by the new feature, even beside banded zones', async () => {
    const h = buildHarness();
    banded(h);
    Object.assign(h.db.zones.dhaka, { useWeightBands: false, charge: 60, additionalCharge: 15 });
    const order = await parity(h, { items: [line('p1', 'v1', 3)] }); // 3 kg legacy: 60 + 2 x 15
    expect(order.deliveryCharge).toBe(90);
  });

  it('an incomplete band configuration never guesses: falls back to the stored charge, identically in both', async () => {
    const h = buildHarness();
    banded(h, { bandExtraCharge: null, charge: 60 });
    const order = await parity(h, { items: [line('p1', 'v1', 3)] });
    expect(order.deliveryCharge).toBe(60);
  });

  describe('with the minimum-order / minimum-quantity rules', () => {
    it('MIN_ORDER_AMOUNT free delivery overrides the band charge (inclusive boundary), preview == order', async () => {
      const h = buildHarness();
      banded(h);
      h.db.rules = [{ priority: 0, conditionType: 'MIN_ORDER_AMOUNT', conditionParams: { amount: 2000 }, actionType: 'FREE_DELIVERY', actionParams: {} }];
      expect((await parity(h)).deliveryCharge).toBe(0); // subtotal exactly 2000
    });
    it('one taka below the minimum keeps the band charge', async () => {
      const h = buildHarness();
      banded(h);
      h.db.rules = [{ priority: 0, conditionType: 'MIN_ORDER_AMOUNT', conditionParams: { amount: 2001 }, actionType: 'FREE_DELIVERY', actionParams: {} }];
      expect((await parity(h)).deliveryCharge).toBe(100); // 2 kg
    });
    it('MIN_QUANTITY flat discount is taken off the band charge, preview == order', async () => {
      const h = buildHarness();
      banded(h);
      h.db.rules = [{ priority: 0, conditionType: 'MIN_QUANTITY', conditionParams: { quantity: 3 }, actionType: 'FLAT_DISCOUNT', actionParams: { amount: 20 } }];
      const two = await parity(h, { items: [line('p2', 'v2', 2)] }); // qty 2: no rule, 1 kg -> 70
      expect(two.deliveryCharge).toBe(70);
      const three = await parity(h, { items: [line('p2', 'v2', 3)], customerPhone: '01733333333' }); // 1.5 kg -> 100 - 20
      expect(three.deliveryCharge).toBe(80);
    });
  });

  it('coupons: an order coupon never touches the band charge; a delivery coupon discounts it last — preview == order', async () => {
    const h = buildHarness();
    banded(h);
    const withOrderCoupon = await parity(h, { couponCode: 'SAVE10' }); // 2 kg -> 100
    expect(withOrderCoupon.deliveryCharge).toBe(100);
    expect(withOrderCoupon.discountAmount).toBe(200);
    h.db.coupons.HALFDEL = {
      id: 'c7', code: 'HALFDEL', isActive: true, startsAt: null, expiresAt: null, maxUses: null, usedCount: 0,
      minOrderValue: null, phoneNumber: null, discountScope: 'DELIVERY', discountType: 'PERCENTAGE',
      discountValue: 50, outsideZoneDiscountValue: null,
    };
    const withDeliveryCoupon = await parity(h, { couponCode: 'HALFDEL', customerPhone: '01722222222' });
    expect(withDeliveryCoupon.deliveryCharge).toBe(50);
    expect(withDeliveryCoupon.discountAmount).toBe(0);
  });

  it('a quantity change between preview and order is reflected only by the quantity actually ordered', async () => {
    const h = buildHarness();
    banded(h);
    const q1: any = await h.service.quote(quoteDto({ items: [line('p2', 'v2', 1)] }) as any);
    const q3: any = await h.service.quote(quoteDto({ items: [line('p2', 'v2', 3)] }) as any);
    expect([q1.deliveryCharge, q3.deliveryCharge]).toEqual([50, 100]);
    const order: any = await h.service.create(baseDto({ items: [line('p2', 'v2', 3)] }) as any);
    expect(order.deliveryCharge).toBe(q3.deliveryCharge);
  });
});


describe('OrdersService.createWithMeta — checkout idempotency', () => {
  const keyed = (over: any = {}) => baseDto({ customerEmail: 'rahim@example.com', idempotencyKey: KEY, ...over });

  it('same key twice: ONE order, stock deducted ONCE, the second call returns the original order (replayed)', async () => {
    const h = buildHarness();
    const first = await h.service.createWithMeta(keyed() as any);
    const second = await h.service.createWithMeta(keyed() as any);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.order.id).toBe(first.order.id);
    expect(second.order.orderNumber).toBe(first.order.orderNumber);
    expect(h.db.orders).toHaveLength(1);
    expect(h.db.inventory.v1.quantity).toBe(8); // 10 - 2, not 10 - 4
    expect(h.db.ledger).toHaveLength(1);
    expect(h.db.outbox).toHaveLength(1);        // exactly one confirmation e-mail job
  });

  it('a replay is not blocked by the duplicate heuristic or the rate limit (the false "already placed" error)', async () => {
    const h = buildHarness();
    await h.service.create(keyed() as any);
    // an UNKEYED identical request IS still rejected as a duplicate…
    await expect(h.service.create(baseDto({ customerEmail: 'rahim@example.com' }) as any)).rejects.toThrow(/already been placed/);
    // …but the keyed retry recovers the original order
    const again: any = await h.service.create(keyed() as any);
    expect(again.orderNumber).toMatch(/^BK\d{6}$/);
    expect(h.db.orders).toHaveLength(1);
  });

  it('a genuine NEW checkout (new key) of the same cart is allowed and deducts stock again', async () => {
    const h = buildHarness();
    await h.service.create(keyed() as any);
    const second: any = await h.service.create(keyed({ idempotencyKey: 'another-key-0123456789abcdef' }) as any);
    expect(h.db.orders).toHaveLength(2);
    expect(second.id).not.toBe(h.db.orders[0].id);
    expect(h.db.inventory.v1.quantity).toBe(6);
  });

  it('simultaneous double click: the loser hits the UNIQUE index, rolls back completely and returns the winner\'s order', async () => {
    const h = buildHarness();
    // the concurrent winner commits its order for this key right before our insert
    h.hooks.beforeOrderCreate = (d: any) => {
      d.orders.push({ __concurrent: true, id: 'ord-winner', orderNumber: 'BK000001', idempotencyKey: KEY, customerPhone: '01712345678', customerEmail: 'rahim@example.com',
        status: OrderStatus.PENDING, paymentStatus: PaymentStatus.UNPAID, items: [{ id: 'i1', productId: 'p1', productVariationId: 'v1', quantity: 2 }] });
    };
    const res = await h.service.createWithMeta(keyed() as any);
    expect(res.replayed).toBe(true);
    expect(res.order.id).toBe('ord-winner');
    expect(h.db.orders).toHaveLength(1);                 // only the winner
    expect(h.db.inventory.v1.quantity).toBe(10);         // loser's stock deduction rolled back
    expect(h.db.outbox).toHaveLength(0);                 // loser wrote no e-mail job
  });

  it('network interruption after commit: the retry (same key) recovers the order instead of failing or duplicating', async () => {
    const h = buildHarness();
    const lost = await h.service.createWithMeta(keyed() as any); // committed; imagine the response never reached the browser
    const recovered = await h.service.createWithMeta(keyed() as any);
    expect(recovered.order.orderNumber).toBe(lost.order.orderNumber);
    expect(h.db.orders).toHaveLength(1);
    expect(h.db.inventory.v1.quantity).toBe(8);
  });

  it('the same key with a DIFFERENT phone or cart is refused (409 IDEMPOTENCY_KEY_REUSED), never returns someone else\'s order', async () => {
    const h = buildHarness();
    await h.service.create(keyed() as any);
    await expect(h.service.create(keyed({ customerPhone: '01999999999' }) as any)).rejects.toMatchObject({ response: { code: 'IDEMPOTENCY_KEY_REUSED' } });
    await expect(h.service.create(keyed({ items: [{ productId: 'p1', productVariationId: 'v1', quantity: 5 }] }) as any)).rejects.toMatchObject({ response: { code: 'IDEMPOTENCY_KEY_REUSED' } });
    expect(h.db.orders).toHaveLength(1);
  });

  it('REDIS OFF: a keyed checkout never touches Redis and still succeeds; REDIS ON behaves identically', async () => {
    const off = buildHarness({ redisThrows: true });
    const a: any = await off.service.create(keyed() as any);
    expect(a.orderNumber).toMatch(/^BK\d{6}$/);
    expect(off.db.inventory.v1.quantity).toBe(8);
    expect(off.redis.tryLock).not.toHaveBeenCalled();
    const on = buildHarness({ redisSetResult: 'OK' });
    const b: any = await on.service.create(keyed() as any);
    expect(b.orderNumber).toMatch(/^BK\d{6}$/);
  });

  it('a pre-commit failure (insufficient stock) throws, leaves nothing behind, and the same key can be used again after the cart is fixed', async () => {
    const h = buildHarness();
    await expect(h.service.create(keyed({ items: [{ productId: 'p1', productVariationId: 'v1', quantity: 99 }] }) as any)).rejects.toBeDefined();
    expect(h.db.orders).toHaveLength(0);
    expect(h.db.inventory.v1.quantity).toBe(10);
    await expect(h.service.create(keyed() as any)).resolves.toBeDefined();
  });

  it('no customer e-mail: no job is queued (nothing to send), the order still succeeds', async () => {
    const h = buildHarness();
    await h.service.create(baseDto({ idempotencyKey: KEY }) as any);
    expect(h.db.outbox).toHaveLength(0);
    expect(h.db.orders).toHaveLength(1);
  });
  // PRODUCTION INCIDENT REGRESSION: a Redis provider whose quota is spent REJECTS every command (the socket stays up).
  it('REDIS REJECTING EVERY COMMAND (spent quota): the order commits once, the e-mail outbox row exists once, and a client retry with the same key creates no duplicate', async () => {
    const h = buildHarness({ redisThrows: true });
    const quota = () => Promise.reject(new Error('ERR max requests limit exceeded'));
    h.redis.del.mockImplementation(quota);
    h.redis.delByPattern.mockImplementation(quota);
    h.redis.get.mockImplementation(quota);
    h.redis.set.mockImplementation(quota);
    h.redis.guardQueue.mockImplementation(quota);
    const dto = baseDto({ customerEmail: 'rahim@example.com', idempotencyKey: KEY });
    const first: any = await h.service.create(dto as any);
    expect(first.orderNumber).toMatch(/^BK\d{6}$/);
    const again: any = await h.service.create(dto as any);
    expect(again.id).toBe(first.id);
    expect(h.db.orders).toHaveLength(1);
    expect(h.db.inventory.v1.quantity).toBe(8); // stock decremented exactly once
    expect(h.db.outbox).toHaveLength(1); // one durable e-mail job, relayed to the queue later
  });
});
