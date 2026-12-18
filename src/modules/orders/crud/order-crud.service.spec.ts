import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { OrderCrudService } from './order-crud.service';

// PHASE 11EB - OrderCrudService against a small in-memory fake database. The fake implements only the Prisma calls the
// service makes, rolls its state back when a transaction callback throws (so atomicity is really exercised), and
// THROWS if the service touches any stock / payment / coupon / invoice model (third-party orders are stock-neutral).

const FORBIDDEN_MODELS = ['inventory', 'stockLedger', 'payment', 'coupon', 'couponRedemption', 'invoice', 'cart'];

function world(opts: { perms?: Record<string, string[]>; variations?: any[] } = {}) {
  const s: any = { orders: new Map<string, any>(), items: [] as any[], events: [] as any[], payments: [] as any[], invoices: new Set<string>(), seq: 0, txCount: 0, log: [] as string[] };
  s.variations = opts.variations ?? [
    { id: 'v1', sku: 'TS-RED-M', productId: 'p1', product: { id: 'p1', name: 'Red Tee' } },
    { id: 'v2', sku: 'CAP-01', productId: 'p2', product: { id: 'p2', name: 'Cap' } },
    { id: 'v3', sku: 'DUP-1', productId: 'p3', product: { id: 'p3', name: 'Dup A' } },
    { id: 'v4', sku: 'dup-1', productId: 'p4', product: { id: 'p4', name: 'Dup B' } },
  ];
  s.failEvent = false;
  s.createFailures = [] as any[]; // errors thrown by successive order.create calls
  const full = (o: any) => ({ ...o, items: s.items.filter((i) => i.orderId === o.id), payments: s.payments.filter((p) => p.orderId === o.id), invoice: s.invoices.has(o.id) ? { id: 'inv' } : null });
  const model: any = {
    order: {
      findFirst: async ({ where }: any) => [...s.orders.values()].find((o) => o.importSource === where.importSource && o.externalOrderId === where.externalOrderId) ?? null,
      findUnique: async ({ where }: any) => (s.orders.get(where.id) ? full(s.orders.get(where.id)) : null),
      findUniqueOrThrow: async ({ where }: any) => {
        s.log.push('read');
        const o = s.orders.get(where.id);
        if (!o) throw new Error('not found');
        return full(o);
      },
      create: async ({ data }: any) => {
        const failure = s.createFailures.shift();
        if (failure) throw failure;
        if ([...s.orders.values()].some((o) => o.importSource && o.importSource === data.importSource && o.externalOrderId === data.externalOrderId)) {
          throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', meta: { target: ['importSource', 'externalOrderId'] } } as any);
        }
        const { items, ...rest } = data;
        const id = `o${++s.seq}`;
        s.orders.set(id, { id, createdAt: new Date(), deletedAt: null, ...rest });
        for (const i of items.create) s.items.push({ id: `i${s.items.length + 1}`, orderId: id, ...i });
        return { id };
      },
      updateMany: async ({ where, data }: any) => {
        const o = s.orders.get(where.id);
        if (!o || (where.status && o.status !== where.status)) return { count: 0 };
        Object.assign(o, data);
        return { count: 1 };
      },
      update: async ({ where, data }: any) => {
        Object.assign(s.orders.get(where.id), data);
        return s.orders.get(where.id);
      },
    },
    orderItem: {
      deleteMany: async ({ where }: any) => void (s.items = s.items.filter((i: any) => i.orderId !== where.orderId)),
      createMany: async ({ data }: any) => void data.forEach((d: any) => s.items.push({ id: `i${s.items.length + 1}`, ...d })),
    },
    productVariation: {
      findMany: async ({ where }: any) => {
        if (where.id) return s.variations.filter((v: any) => where.id.in.includes(v.id));
        const wanted = where.OR.map((c: any) => c.sku.equals.toLowerCase());
        return s.variations.filter((v: any) => wanted.includes(String(v.sku).toLowerCase()));
      },
    },
    orderEvent: {
      create: async ({ data }: any) => {
        if (s.failEvent) throw new Error('event write failed');
        s.events.push(data);
        return { id: `e${s.events.length}` };
      },
    },
  };
  const snapshot = () => JSON.stringify([[...s.orders.entries()], s.items, s.events]);
  const restore = (j: string) => {
    const [o, i, e] = JSON.parse(j);
    s.orders = new Map(o);
    s.items = i;
    s.events = e;
  };
  const prisma: any = new Proxy(model, {
    get: (t, k: string) => {
      if (k === '$queryRaw') {
        // tagged template: (strings, ...values). The fake records the lock statement and answers like Postgres would.
        return async (strings: TemplateStringsArray, id: string) => {
          s.log.push(`sql:${strings.join('?').replace(/\s+/g, ' ').trim()}`);
          return s.orders.has(id) ? [{ id }] : [];
        };
      }
      if (k === '$transaction') {
        return async (fn: any) => {
          s.txCount++;
          const snap = snapshot();
          try {
            return await fn(prisma);
          } catch (e) {
            restore(snap);
            throw e;
          }
        };
      }
      if (FORBIDDEN_MODELS.includes(k)) throw new Error(`third-party order code touched forbidden model "${k}"`);
      return t[k];
    },
  });
  const perms = opts.perms ?? { admin: ['orders.import', 'orders.update', 'orders.edit_pricing', 'orders.create'] };
  const permissions: any = { userHasPermission: jest.fn(async (u: string, k: string) => (perms[u] ?? []).includes(k)) };
  const auditLog: any = { record: jest.fn(async () => undefined) };
  const orders: any = {
    findOne: jest.fn(async (id: string) => {
      const o = [...s.orders.values()].find((x) => (x.id === id || x.orderNumber === id) && !x.deletedAt);
      if (!o) throw new NotFoundException('Order not found');
      return full(o);
    }),
    findAll: jest.fn(async (p: any) => ({ data: [], meta: p })),
    update: jest.fn(async (id: string) => ({ id, delegated: 'update' })),
    updateItems: jest.fn(async (id: string) => ({ id, delegated: 'updateItems' })),
    updateStatus: jest.fn(async (id: string) => ({ id, delegated: 'updateStatus' })),
    // 00G: the Super Admin edit window is decided by OrdersService; for these tests nobody is inside it (existing rules unchanged)
    superAdminEditWindowOpen: jest.fn(async () => false),
    isSuperAdminActor: jest.fn(async (actorId: string) => actorId === 'super'),
    updatePaymentStatus: jest.fn(async (id: string) => ({ id, delegated: 'updatePaymentStatus' })),
    createAsAdmin: jest.fn(async () => ({ id: 'web', delegated: 'createAsAdmin' })),
  };
  const svc: any = new OrderCrudService(prisma, permissions, auditLog, orders);
  let n = 0;
  svc.resolveStore = async () => null;
  svc.allocateNumber = async () => ({ orderNumber: `BK-${String(++n).padStart(4, '0')}`, source: 'GENERATED', externalOrderNumber: null, scope: 'GLOBAL' });
  const seed = (o: any = {}, lines?: any[]) => {
    const id = o.id ?? `s${++s.seq}`;
    s.orders.set(id, {
      id, orderNumber: `BK-S${id}`, status: 'PENDING', paymentStatus: 'UNPAID', importSource: 'Daraz BD', externalOrderId: `X-${id}`, creationChannel: 'THIRD_PARTY',
      customerName: 'Old Name', customerPhone: '01711000000', customerEmail: null, shippingAddress: 'Old address 123', shippingAddressSnapshot: null,
      subtotal: 100, discountAmount: 0, deliveryCharge: 0, total: 100, deletedAt: null, ...o,
    });
    for (const l of lines ?? [{ productId: 'p1', productVariationId: 'v1', productNameSnapshot: 'Red Tee', skuSnapshot: 'TS-RED-M', unitPrice: 50, quantity: 2, lineTotal: 100 }]) {
      s.items.push({ id: `i${s.items.length + 1}`, orderId: id, ...l });
    }
    return id;
  };
  return { s, svc, prisma, permissions, auditLog, orders, seed };
}

const valid = (over: any = {}) => ({
  sourceName: 'Daraz BD',
  sourcePlatform: 'OTHER',
  externalOrderId: 'DZ-1',
  customerName: 'Rahim Uddin',
  customerPhone: '+8801711000000',
  shippingAddress: 'House 5, Road 3, Dhanmondi, Dhaka',
  items: [{ sku: ' ts-red-m ', quantity: 2, unitPrice: 450 }, { productVariationId: 'v2', quantity: 1, unitPrice: 300 }],
  discountAmount: 50,
  deliveryCharge: 60,
  paymentMethod: 'bKash',
  externalStatus: 'delivered',
  externalPaymentStatus: 'paid',
  ...over,
});
const fail = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as any;
  }
  return null;
};

describe('createThirdParty', () => {
  it('needs orders.import (no database access without it)', async () => {
    const w = world({ perms: { staff: ['orders.view', 'orders.update', 'orders.create'] } });
    expect(await fail(w.svc.createThirdParty(valid(), 'staff'))).toBeInstanceOf(ForbiddenException);
    expect(await fail(w.svc.createThirdParty(valid(), undefined as any))).toBeInstanceOf(ForbiddenException);
    expect(w.s.txCount).toBe(0);
    expect(w.s.orders.size).toBe(0);
  });

  it('stores the order, its lines (resolved by sku and by id) and an IMPORTED event in one transaction', async () => {
    const w = world();
    const out = await w.svc.createThirdParty(valid(), 'admin');
    expect(w.s.txCount).toBe(1);
    const row = [...w.s.orders.values()][0];
    expect(row).toMatchObject({
      orderNumber: 'BK-0001', importSource: 'Daraz BD', sourceName: 'Daraz BD', externalOrderId: 'DZ-1', creationChannel: 'THIRD_PARTY',
      status: 'PENDING', paymentStatus: 'UNPAID', customerId: null, createdById: 'admin', platformFee: 0,
      subtotal: 1200, discountAmount: 50, deliveryCharge: 60, total: 1210, paymentMethodSnapshot: 'bKash', externalStatus: 'delivered', externalPaymentStatus: 'paid',
    });
    expect(row.importedAt).toBeInstanceOf(Date);
    expect(w.s.items.map((i: any) => [i.productVariationId, i.productId, i.quantity, i.unitPrice, i.lineTotal, i.productNameSnapshot])).toEqual([
      ['v1', 'p1', 2, 450, 900, 'Red Tee'],
      ['v2', 'p2', 1, 300, 300, 'Cap'],
    ]);
    expect(w.s.items[0].skuSnapshot).toBe('ts-red-m'); // trimmed, as the source sent it
    expect(w.s.events).toHaveLength(1);
    expect(w.s.events[0]).toMatchObject({ type: 'IMPORTED', channel: 'THIRD_PARTY', actorType: 'ADMIN', actorId: 'admin', toStatus: 'PENDING', toPaymentStatus: 'UNPAID' });
    expect(w.auditLog.record).toHaveBeenCalled();
    expect((out as any).id).toBe(row.id);
  });

  it('never touches stock, payments, coupons or invoices (the fake throws if it does)', async () => {
    const w = world();
    await expect(w.svc.createThirdParty(valid(), 'admin')).resolves.toBeDefined();
  });

  it('server computes the totals; a wrong declared total is a 400 and nothing is stored', async () => {
    const w = world();
    const e = await fail(w.svc.createThirdParty(valid({ total: 5 }), 'admin'));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify(e.getResponse())).toMatch(/total must equal/);
    expect(w.s.orders.size).toBe(0);
    expect(w.s.txCount).toBe(0);
  });

  it('rejects a client-supplied BIKUBUY platform, bad input, unknown SKU, unknown variation id and an ambiguous SKU', async () => {
    const w = world();
    expect(await fail(w.svc.createThirdParty(valid({ sourcePlatform: 'BIKUBUY' }), 'admin'))).toBeInstanceOf(BadRequestException);
    expect(await fail(w.svc.createThirdParty(valid({ customerPhone: 'x' }), 'admin'))).toBeInstanceOf(BadRequestException);
    const noSku = await fail(w.svc.createThirdParty(valid({ discountAmount: 0, deliveryCharge: 0, items: [{ sku: 'NOPE', quantity: 1, unitPrice: 1 }] }), 'admin'));
    expect(JSON.stringify(noSku.getResponse())).toMatch(/does not match any Bikubuy product variation/);
    const noId = await fail(w.svc.createThirdParty(valid({ discountAmount: 0, deliveryCharge: 0, items: [{ productVariationId: 'zzz', quantity: 1, unitPrice: 1 }] }), 'admin'));
    expect(JSON.stringify(noId.getResponse())).toMatch(/productVariationId does not match/);
    const amb = await fail(w.svc.createThirdParty(valid({ discountAmount: 0, deliveryCharge: 0, items: [{ sku: 'DUP-1', quantity: 1, unitPrice: 1 }] }), 'admin'));
    expect(JSON.stringify(amb.getResponse())).toMatch(/more than one Bikubuy variation/);
    expect(w.s.orders.size).toBe(0);
    expect(w.s.items).toHaveLength(0);
  });

  it('the same variation given once by sku and once by id is rejected (no double line)', async () => {
    const w = world();
    const e = await fail(w.svc.createThirdParty(valid({ discountAmount: 0, deliveryCharge: 0, items: [{ sku: 'CAP-01', quantity: 1, unitPrice: 1 }, { productVariationId: 'v2', quantity: 1, unitPrice: 1 }] }), 'admin'));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(w.s.orders.size).toBe(0);
  });

  it('an external order that already exists is a 409 (same source + id); another source with the same id is fine', async () => {
    const w = world();
    await w.svc.createThirdParty(valid(), 'admin');
    const e = await fail(w.svc.createThirdParty(valid(), 'admin'));
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse()).toMatchObject({ code: 'DUPLICATE_EXTERNAL_ORDER' });
    expect(w.s.orders.size).toBe(1);
    await expect(w.svc.createThirdParty(valid({ sourceName: 'Pickaboo' }), 'admin')).resolves.toBeDefined();
    expect(w.s.orders.size).toBe(2);
  });

  it('a concurrent duplicate caught by the unique index is also a 409 and leaves no partial rows', async () => {
    const w = world();
    w.s.createFailures.push(new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', meta: { target: ['importSource', 'externalOrderId'] } } as any));
    const e = await fail(w.svc.createThirdParty(valid(), 'admin'));
    expect(e).toBeInstanceOf(ConflictException);
    expect(w.s.orders.size).toBe(0);
    expect(w.s.items).toHaveLength(0);
  });

  it('a generated order-number collision re-runs the whole transaction and then succeeds', async () => {
    const w = world();
    w.s.createFailures.push(new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', meta: { target: ['orderNumber'] } } as any));
    await expect(w.svc.createThirdParty(valid(), 'admin')).resolves.toBeDefined();
    expect(w.s.txCount).toBe(2);
    expect(w.s.orders.size).toBe(1);
    expect(w.s.events).toHaveLength(1);
  });

  it('gives up with a 409 after three colliding attempts', async () => {
    const w = world();
    for (let i = 0; i < 3; i++) w.s.createFailures.push(new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', meta: { target: ['orderNumber'] } } as any));
    expect(await fail(w.svc.createThirdParty(valid(), 'admin'))).toBeInstanceOf(ConflictException);
    expect(w.s.orders.size).toBe(0);
  });

  it('atomic: if the history event cannot be written the order and its lines are rolled back', async () => {
    const w = world();
    w.s.failEvent = true;
    const e = await fail(w.svc.createThirdParty(valid(), 'admin'));
    expect(e).toBeTruthy();
    expect(w.s.orders.size).toBe(0);
    expect(w.s.items).toHaveLength(0);
  });
});

describe('createThirdPartyBulk', () => {
  it('needs orders.import', async () => {
    const w = world({ perms: { staff: ['orders.update'] } });
    expect(await fail(w.svc.createThirdPartyBulk([valid()], 'staff'))).toBeInstanceOf(ForbiddenException);
    expect(w.s.txCount).toBe(0);
  });

  it('reports each order separately; one bad order never blocks the others; each order is its own transaction', async () => {
    const w = world();
    const r = await w.svc.createThirdPartyBulk(
      [
        valid({ externalOrderId: 'A' }),
        valid({ externalOrderId: 'B', customerPhone: 'bad' }), // INVALID
        valid({ externalOrderId: 'A' }), // duplicate inside the request
        valid({ externalOrderId: 'C', discountAmount: 0, deliveryCharge: 0, items: [{ sku: 'NOPE', quantity: 1, unitPrice: 1 }] }), // INVALID at resolution
        valid({ externalOrderId: 'D' }),
      ],
      'admin',
    );
    expect(r).toMatchObject({ total: 5, created: 2, duplicates: 1, invalid: 2, failed: 0 });
    expect(r.results.map((x: any) => [x.index, x.status])).toEqual([[0, 'CREATED'], [1, 'INVALID'], [2, 'DUPLICATE'], [3, 'INVALID'], [4, 'CREATED']]);
    expect(r.results[0].orderNumber).toBe('BK-0001');
    expect(w.s.orders.size).toBe(2);
    expect(w.s.items).toHaveLength(4);
    expect(w.s.events).toHaveLength(2);
  });

  it('an order already in the database is DUPLICATE with its number, not an error', async () => {
    const w = world();
    await w.svc.createThirdParty(valid({ externalOrderId: 'A' }), 'admin');
    const r = await w.svc.createThirdPartyBulk([valid({ externalOrderId: 'A' }), valid({ externalOrderId: 'B' })], 'admin');
    expect(r).toMatchObject({ created: 1, duplicates: 1 });
    expect(r.results[0]).toMatchObject({ status: 'DUPLICATE', orderNumber: 'BK-0001' });
  });

  it('an unexpected error becomes FAILED with a fixed message (no customer data) and the rest continue', async () => {
    const w = world();
    w.s.createFailures.push(new Error('boom with SECRET-NAME Rahim Uddin'));
    const r = await w.svc.createThirdPartyBulk([valid({ externalOrderId: 'A' }), valid({ externalOrderId: 'B' })], 'admin');
    expect(r).toMatchObject({ created: 1, failed: 1 });
    expect(r.results[0]).toMatchObject({ status: 'FAILED', errors: ['Unexpected error while recording this order'] });
    expect(JSON.stringify(r)).not.toMatch(/SECRET-NAME/);
    expect(w.s.orders.size).toBe(1);
  });
});

describe('updateThirdParty', () => {
  it('needs orders.update', async () => {
    const w = world({ perms: { staff: ['orders.view', 'orders.import'] } });
    const id = w.seed();
    expect(await fail(w.svc.updateThirdParty(id, { customerName: 'X' } as any, 'staff'))).toBeInstanceOf(ForbiddenException);
    expect(w.s.orders.get(id).customerName).toBe('Old Name');
  });

  it('is refused for a website order (404 pointing at the website endpoint) and changes nothing', async () => {
    const w = world();
    const id = w.seed({ importSource: null, creationChannel: 'WEBSITE', externalOrderId: null });
    const e = await fail(w.svc.updateThirdParty(id, { customerName: 'X' } as any, 'admin'));
    expect(e).toBeInstanceOf(NotFoundException);
    expect(e.message).toMatch(/\/orders\/website\/:id/);
    expect(w.s.orders.get(id).customerName).toBe('Old Name');
    expect(w.s.txCount).toBe(0);
  });

  it('identity, ownership and Bikubuy-state fields are refused even if they reach the service', async () => {
    const w = world();
    const id = w.seed();
    for (const bad of [{ externalOrderId: 'new' }, { sourceName: 'Other' }, { customerId: 'c1' }, { status: 'COMPLETED' }, { paymentStatus: 'PAID' }]) {
      const e = await fail(w.svc.updateThirdParty(id, bad as any, 'admin'));
      expect(e).toBeInstanceOf(BadRequestException);
      expect(e.message).toMatch(/cannot be changed/);
    }
    expect(w.s.txCount).toBe(0);
  });

  it('a details-only edit needs no pricing permission, leaves lines and money alone, and records field NAMES only', async () => {
    const w = world({ perms: { u: ['orders.update'] } });
    const id = w.seed({ paymentMethodSnapshot: 'bKash' });
    await w.svc.updateThirdParty(id, { customerName: 'New Name', shippingAddress: 'New address 456', shippingAddressSnapshot: { division: ' Dhaka ', area: '' }, externalStatus: 'shipped' } as any, 'u');
    const o = w.s.orders.get(id);
    expect(o).toMatchObject({ customerName: 'New Name', shippingAddress: 'New address 456', paymentMethodSnapshot: 'bKash', externalStatus: 'shipped', total: 100 });
    expect(o.shippingAddressSnapshot).toEqual({ division: 'Dhaka' });
    expect(w.s.items).toHaveLength(1);
    expect(w.s.events).toHaveLength(1);
    expect(w.s.events[0].type).toBe('DETAILS_EDITED');
    expect(w.s.events[0].metadata.fields).toEqual(['customerName', 'externalStatus', 'shippingAddress', 'shippingAddressSnapshot']);
    expect(JSON.stringify(w.s.events)).not.toMatch(/New Name|New address/);
  });

  it('payment method edits remain Super Admin only', async () => {
    const w = world();
    const id = w.seed({ paymentMethodSnapshot: 'bKash' });
    await expect(w.svc.updateThirdParty(id, { paymentMethod: 'Nagad' } as any, 'admin')).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.s.orders.get(id).paymentMethodSnapshot).toBe('bKash');
    w.permissions.userHasPermission.mockResolvedValue(true);
    await w.svc.updateThirdParty(id, { paymentMethod: 'Nagad' } as any, 'super');
    expect(w.s.orders.get(id).paymentMethodSnapshot).toBe('Nagad');
  });

  it('a value that did not change records nothing; an edit that changes nothing is a 400', async () => {
    const w = world();
    const id = w.seed();
    const e = await fail(w.svc.updateThirdParty(id, { customerName: 'Old Name' } as any, 'admin'));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.message).toMatch(/Nothing to update/);
    expect(w.s.events).toHaveLength(0);
  });

  it('validates the fields that are present', async () => {
    const w = world();
    const id = w.seed();
    expect(await fail(w.svc.updateThirdParty(id, { customerPhone: 'bad' } as any, 'admin'))).toBeInstanceOf(BadRequestException);
    expect(await fail(w.svc.updateThirdParty(id, { sourcePlatform: 'BIKUBUY' } as any, 'admin'))).toBeInstanceOf(BadRequestException);
    expect(await fail(w.svc.updateThirdParty(id, { shippingAddressSnapshot: { country: 'BD' } } as any, 'admin'))).toBeInstanceOf(BadRequestException);
  });

  it('items / discount / delivery need orders.edit_pricing on top of orders.update', async () => {
    const w = world({ perms: { u: ['orders.update'] } });
    const id = w.seed();
    for (const body of [{ items: [{ sku: 'CAP-01', quantity: 1, unitPrice: 5 }] }, { discountAmount: 1 }, { deliveryCharge: 1 }]) {
      const e = await fail(w.svc.updateThirdParty(id, body as any, 'u'));
      expect(e).toBeInstanceOf(ForbiddenException);
      expect(e.message).toMatch(/orders\.edit_pricing/);
    }
    expect(w.s.txCount).toBe(0);
    expect(w.s.items).toHaveLength(1);
  });

  it('replacing the items recomputes subtotal and total, records the line diff, and moves no stock', async () => {
    const w = world();
    const id = w.seed();
    await w.svc.updateThirdParty(id, { items: [{ sku: 'CAP-01', quantity: 3, unitPrice: 100.5 }, { productVariationId: 'v1', quantity: 1, unitPrice: 20 }], deliveryCharge: 40 } as any, 'admin');
    const o = w.s.orders.get(id);
    expect(o).toMatchObject({ subtotal: 321.5, discountAmount: 0, deliveryCharge: 40, total: 361.5 });
    expect(w.s.items.filter((i: any) => i.orderId === id).map((i: any) => [i.productVariationId, i.quantity, i.unitPrice, i.lineTotal])).toEqual([['v2', 3, 100.5, 301.5], ['v1', 1, 20, 20]]);
    const ev = w.s.events.find((e: any) => e.type === 'ITEMS_EDITED');
    expect(ev.metadata).toMatchObject({ stock: 'NEUTRAL_IMPORTED', total: '361.5' });
    expect(ev.metadata.changes.map((c: any) => [c.variationId, c.kind])).toEqual([['v1', 'QUANTITY_CHANGED'], ['v2', 'ADDED']]);
  });

  it('a discount-only edit reuses the stored lines', async () => {
    const w = world();
    const id = w.seed();
    await w.svc.updateThirdParty(id, { discountAmount: 25 } as any, 'admin');
    expect(w.s.orders.get(id)).toMatchObject({ subtotal: 100, discountAmount: 25, total: 75 });
    expect(w.s.items).toHaveLength(1);
  });

  it('a declared total is a cross-check; alone it is a 400', async () => {
    const w = world();
    const id = w.seed();
    await expect(w.svc.updateThirdParty(id, { discountAmount: 25, total: 75 } as any, 'admin')).resolves.toBeDefined();
    expect(await fail(w.svc.updateThirdParty(id, { discountAmount: 10, total: 1 } as any, 'admin'))).toBeInstanceOf(BadRequestException);
    expect(w.s.orders.get(id).total).toBe(75);
    const e = await fail(w.svc.updateThirdParty(id, { total: 75 } as any, 'admin'));
    expect(e.message).toMatch(/cross-check/);
  });

  it.each([
    ['SHIPPED', { status: 'SHIPPED' }, /can only be edited while/],
    ['COMPLETED', { status: 'COMPLETED' }, /can only be edited while/],
    ['CANCELLED', { status: 'CANCELLED' }, /can only be edited while/],
    ['PAID', { paymentStatus: 'PAID' }, /payment is already recorded/],
    ['PARTIALLY_PAID', { paymentStatus: 'PARTIALLY_PAID' }, /payment is already recorded/],
  ])('money edits are blocked on a %s order and nothing changes', async (_n, state, msg) => {
    const w = world();
    const id = w.seed(state as any);
    const e = await fail(w.svc.updateThirdParty(id, { items: [{ sku: 'CAP-01', quantity: 1, unitPrice: 9 }] } as any, 'admin'));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.message).toMatch(msg as RegExp);
    expect(w.s.items.map((i: any) => i.productVariationId)).toEqual(['v1']); // rolled back / untouched
    expect(w.s.orders.get(id).total).toBe(100);
  });

  it('money edits are blocked once a payment row or an invoice exists', async () => {
    const w = world();
    const a = w.seed();
    w.s.payments.push({ id: 'p', orderId: a });
    expect((await fail(w.svc.updateThirdParty(a, { discountAmount: 1 } as any, 'admin'))).message).toMatch(/payment is already recorded/);
    const b = w.seed();
    w.s.invoices.add(b);
    expect((await fail(w.svc.updateThirdParty(b, { discountAmount: 1 } as any, 'admin'))).message).toMatch(/invoice/);
  });

  it('details can still be corrected on a shipped / paid third-party order (only money is locked)', async () => {
    const w = world();
    const id = w.seed({ status: 'SHIPPED', paymentStatus: 'PAID' });
    await expect(w.svc.updateThirdParty(id, { customerName: 'Fixed Name' } as any, 'admin')).resolves.toBeDefined();
    expect(w.s.orders.get(id).customerName).toBe('Fixed Name');
  });

  it('atomic: an invalid result (discount above the new subtotal) rolls the item replacement back', async () => {
    const w = world();
    const id = w.seed({ discountAmount: 90, total: 10 }, undefined);
    const e = await fail(w.svc.updateThirdParty(id, { items: [{ sku: 'CAP-01', quantity: 1, unitPrice: 1 }] } as any, 'admin'));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(w.s.items.filter((i: any) => i.orderId === id).map((i: any) => i.productVariationId)).toEqual(['v1']);
    expect(w.s.orders.get(id).subtotal).toBe(100);
  });

  it('atomic: if the history event fails the whole edit (details and items) is rolled back', async () => {
    const w = world();
    const id = w.seed();
    w.s.failEvent = true;
    expect(await fail(w.svc.updateThirdParty(id, { customerName: 'Changed', items: [{ sku: 'CAP-01', quantity: 1, unitPrice: 9 }] } as any, 'admin'))).toBeTruthy();
    expect(w.s.orders.get(id).customerName).toBe('Old Name');
    expect(w.s.items.filter((i: any) => i.orderId === id).map((i: any) => i.productVariationId)).toEqual(['v1']);
  });

  it('takes the row lock (SELECT ... FOR UPDATE) before it reads the order it is going to change', async () => {
    const w = world();
    const id = w.seed();
    await w.svc.updateThirdParty(id, { customerName: 'Y' } as any, 'admin');
    const lock = w.s.log.findIndex((l: string) => /^sql:SELECT id FROM orders WHERE id = \? FOR UPDATE$/.test(l));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(w.s.log.indexOf('read')).toBeGreaterThan(lock);
  });

  it('judges the edit on the state found under the lock: money locked by a concurrent shipment is refused, nothing changes', async () => {
    const w = world();
    const id = w.seed();
    const realFindOne = w.orders.findOne;
    w.orders.findOne = jest.fn(async (x: string) => {
      const o = await realFindOne(x);
      w.s.orders.get(id).status = 'SHIPPED'; // someone else moved it after the unlocked read
      return o;
    });
    const e: any = await fail(w.svc.updateThirdParty(id, { discountAmount: 5 } as any, 'admin'));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(w.s.orders.get(id).discountAmount).toBe(0);
  });

  it('a details edit stays valid when only the status moved concurrently (details are editable in any status)', async () => {
    const w = world();
    const id = w.seed();
    const realFindOne = w.orders.findOne;
    w.orders.findOne = jest.fn(async (x: string) => {
      const o = await realFindOne(x);
      w.s.orders.get(id).status = 'CONFIRMED';
      return o;
    });
    await w.svc.updateThirdParty(id, { customerName: 'Y' } as any, 'admin');
    expect(w.s.orders.get(id).customerName).toBe('Y');
    expect(w.s.orders.get(id).status).toBe('CONFIRMED');
  });

  it('the no-op check is repeated under the lock (a concurrent identical edit makes this one "Nothing to update")', async () => {
    const w = world();
    const id = w.seed();
    const realFindOne = w.orders.findOne;
    w.orders.findOne = jest.fn(async (x: string) => {
      const o = await realFindOne(x);
      w.s.orders.get(id).customerName = 'Y'; // another editor already applied the same change
      return o;
    });
    expect(await fail(w.svc.updateThirdParty(id, { customerName: 'Y' } as any, 'admin'))).toBeInstanceOf(BadRequestException);
    expect(w.s.events.length).toBe(0);
  });

  it('expectedUpdatedAt: a stale value is a 409 and writes nothing; the current value is accepted', async () => {
    const w = world();
    const id = w.seed({ updatedAt: new Date('2027-01-10T10:00:00.000Z') });
    const stale = await fail(w.svc.updateThirdParty(id, { customerName: 'Y', expectedUpdatedAt: '2027-01-10T09:00:00.000Z' } as any, 'admin'));
    expect(stale).toBeInstanceOf(ConflictException);
    expect(w.s.orders.get(id).customerName).toBe('Old Name');
    await w.svc.updateThirdParty(id, { customerName: 'Y', expectedUpdatedAt: '2027-01-10T10:00:00.000Z' } as any, 'admin');
    expect(w.s.orders.get(id).customerName).toBe('Y');
  });

  it('an order deleted by someone else after the unlocked read is a 409', async () => {
    const w = world();
    const id = w.seed();
    const realFindOne = w.orders.findOne;
    w.orders.findOne = jest.fn(async (x: string) => {
      const o = await realFindOne(x);
      w.s.orders.get(id).deletedAt = new Date();
      return o;
    });
    expect(await fail(w.svc.updateThirdParty(id, { customerName: 'Y' } as any, 'admin'))).toBeInstanceOf(ConflictException);
  });
});

describe('legacy /orders/:id routes', () => {
  it('details edit of a third-party order goes through the third-party rules (immutable fields, lock, history)', async () => {
    const w = world();
    const id = w.seed();
    await w.svc.updateDetailsAnyKind(id, { customerName: 'Legacy' } as any, 'admin');
    expect(w.orders.update).not.toHaveBeenCalled();
    expect(w.s.orders.get(id).customerName).toBe('Legacy');
    expect(w.s.events.map((e: any) => e.type)).toContain('DETAILS_EDITED');
  });

  it('details edit of a website order is delegated unchanged to the existing update', async () => {
    const w = world();
    const id = w.seed({ importSource: null, creationChannel: 'ADMIN', externalOrderId: null });
    await w.svc.updateDetailsAnyKind(id, { customerName: 'W' } as any, 'admin');
    expect(w.orders.update).toHaveBeenCalledWith(id, { customerName: 'W' }, 'admin');
  });

  it('legacy items edit is refused for a third-party order (pointer to /orders/third-party) and allowed for a website order', async () => {
    const w = world();
    const tp = w.seed();
    const web = w.seed({ importSource: null, creationChannel: 'ADMIN', externalOrderId: null });
    const e: any = await fail(w.svc.assertLegacyItemsEditAllowed(tp));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(String(e.message)).toContain('/orders/third-party/');
    await expect(w.svc.assertLegacyItemsEditAllowed(web)).resolves.toBeUndefined();
  });
});

describe('source guard (website vs third-party)', () => {
  it('each kind is invisible to the other kind\'s endpoints', async () => {
    const w = world();
    const web = w.seed({ importSource: null, creationChannel: 'WEBSITE', externalOrderId: null });
    const tp = w.seed();
    const legacy = w.seed({ importSource: null, creationChannel: null, externalOrderId: null }); // pre-11CA order
    await expect(w.svc.detail('WEBSITE', web)).resolves.toBeDefined();
    await expect(w.svc.detail('WEBSITE', legacy)).resolves.toBeDefined();
    await expect(w.svc.detail('THIRD_PARTY', tp)).resolves.toBeDefined();
    const a = await fail(w.svc.detail('WEBSITE', tp));
    expect(a).toBeInstanceOf(NotFoundException);
    expect(a.message).toMatch(/\/orders\/third-party\/:id/);
    const b = await fail(w.svc.detail('THIRD_PARTY', web));
    expect(b).toBeInstanceOf(NotFoundException);
    expect(b.message).toMatch(/\/orders\/website\/:id/);
  });

  it('a soft-deleted order is not reachable (no delete/restore feature is added here)', async () => {
    const w = world();
    const id = w.seed({ deletedAt: new Date() });
    expect(await fail(w.svc.detail('THIRD_PARTY', id))).toBeInstanceOf(NotFoundException);
  });

  it('works by order number as well as by id', async () => {
    const w = world();
    const id = w.seed();
    await expect(w.svc.detail('THIRD_PARTY', w.s.orders.get(id).orderNumber)).resolves.toBeDefined();
  });
});

describe('website orders are delegated to the existing workflows', () => {
  it('createWebsite needs orders.create and runs the existing manual-order pipeline', async () => {
    const w = world({ perms: { staff: ['orders.view'], admin: ['orders.create'] } });
    expect(await fail(w.svc.createWebsite({} as any, 'staff'))).toBeInstanceOf(ForbiddenException);
    expect(w.orders.createAsAdmin).not.toHaveBeenCalled();
    await w.svc.createWebsite({ a: 1 } as any, 'admin');
    expect(w.orders.createAsAdmin).toHaveBeenCalledWith({ a: 1 }, 'admin');
  });

  it('updateWebsite needs orders.update, refuses third-party orders and passes the resolved id on', async () => {
    const w = world({ perms: { staff: ['orders.view'], admin: ['orders.update'] } });
    const web = w.seed({ importSource: null, creationChannel: 'WEBSITE', externalOrderId: null });
    const tp = w.seed();
    expect(await fail(w.svc.updateWebsite(web, { customerName: 'N' } as any, 'staff'))).toBeInstanceOf(ForbiddenException);
    expect(await fail(w.svc.updateWebsite(tp, { customerName: 'N' } as any, 'admin'))).toBeInstanceOf(NotFoundException);
    expect(w.orders.update).not.toHaveBeenCalled();
    await w.svc.updateWebsite(w.s.orders.get(web).orderNumber, { customerName: 'N' } as any, 'admin');
    expect(w.orders.update).toHaveBeenCalledWith(web, { customerName: 'N' }, 'admin');
  });

  it('updateWebsite normalises the structured address and skips a no-op write', async () => {
    const w = world({ perms: { admin: ['orders.update'] } });
    const web = w.seed({ importSource: null, creationChannel: 'WEBSITE', externalOrderId: null, shippingAddressSnapshot: { division: 'Dhaka' } });
    await w.svc.updateWebsite(web, { shippingAddressSnapshot: { division: ' Dhaka ', x: 'y' } } as any, 'admin').catch(() => undefined);
    // 'x' is not a supported field -> rejected before delegation
    expect(w.orders.update).not.toHaveBeenCalled();
    expect((await fail(w.svc.updateWebsite(web, { shippingAddressSnapshot: { division: 'Dhaka' } } as any, 'admin'))).message).toMatch(/Nothing to update/);
    await w.svc.updateWebsite(web, { shippingAddressSnapshot: { division: 'Chattogram', area: ' Agrabad ' } } as any, 'admin');
    expect(w.orders.update).toHaveBeenCalledWith(web, { shippingAddressSnapshot: { division: 'Chattogram', area: 'Agrabad' } }, 'admin');
  });

  it('updateWebsiteItems delegates (with the idempotency key) only for website orders', async () => {
    const w = world({ perms: { admin: ['orders.update'] } });
    const web = w.seed({ importSource: null, creationChannel: 'WEBSITE', externalOrderId: null });
    const tp = w.seed();
    expect(await fail(w.svc.updateWebsiteItems(tp, { items: [] } as any, 'admin', 'k'))).toBeInstanceOf(NotFoundException);
    await w.svc.updateWebsiteItems(web, { items: [] } as any, 'admin', 'key-1234567890123456');
    expect(w.orders.updateItems).toHaveBeenCalledWith(web, { items: [] }, 'admin', 'key-1234567890123456');
  });

  it.each([
    ['setStatus', 'updateStatus', 'COMPLETED'],
    ['setPaymentStatus', 'updatePaymentStatus', 'PAID'],
  ])('%s delegates for the matching kind only', async (method, target, value) => {
    const w = world();
    const web = w.seed({ importSource: null, creationChannel: 'WEBSITE', externalOrderId: null });
    const tp = w.seed();
    expect(await fail(w.svc[method]('THIRD_PARTY', web, value, 'admin'))).toBeInstanceOf(NotFoundException);
    expect(await fail(w.svc[method]('WEBSITE', tp, value, 'admin'))).toBeInstanceOf(NotFoundException);
    expect(w.orders[target]).not.toHaveBeenCalled();
    await w.svc[method]('WEBSITE', web, value, 'admin');
    await w.svc[method]('THIRD_PARTY', tp, value, 'admin');
    expect(w.orders[target]).toHaveBeenCalledTimes(2);
    expect(w.orders[target]).toHaveBeenCalledWith(tp, value, 'admin');
  });
});

describe('lists', () => {
  it('pass the kind, bound the page size and reject unknown statuses', async () => {
    const w = world();
    await w.svc.list('THIRD_PARTY', { page: 0, limit: 5000, status: 'PENDING', sourceName: 'Daraz BD' });
    expect(w.orders.findAll).toHaveBeenCalledWith(expect.objectContaining({ kind: 'THIRD_PARTY', page: 1, limit: 100, status: 'PENDING', sourceName: 'Daraz BD', sortOrder: 'desc' }));
    expect((w.orders.findAll as jest.Mock).mock.calls[0][0].search).toBeUndefined(); // sourceName is its own filter, not the free-text search
    await w.svc.list('THIRD_PARTY', { search: 'rahim', sourceName: 'Daraz BD' });
    expect(w.orders.findAll).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'rahim', sourceName: 'Daraz BD' }));
    await w.svc.list('WEBSITE', { search: 'rahim', sourceName: 'ignored' });
    expect(w.orders.findAll).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'WEBSITE', search: 'rahim' }));
    expect((w.orders.findAll as jest.Mock).mock.calls.at(-1)![0].sourceName).toBeUndefined();
    expect(await fail(Promise.resolve().then(() => w.svc.list('WEBSITE', { status: 'NOPE' })))).toBeInstanceOf(BadRequestException);
    expect(await fail(Promise.resolve().then(() => w.svc.list('WEBSITE', { paymentStatus: 'NOPE' })))).toBeInstanceOf(BadRequestException);
  });
});
