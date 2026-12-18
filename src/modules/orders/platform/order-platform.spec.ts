/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException } from '@nestjs/common';
import { ensureOrderPlatform, findPlatformDuplicate, isPlatformIdentityConflict } from './order-platform.tx';
import { OrderPlatformService } from './order-platform.service';
import { OrdersController } from '../orders.controller';
import { OrderCrudService, DuplicateThirdPartyOrderError } from '../crud/order-crud.service';
import { PERMISSIONS_KEY } from '../../../common/decorators/require-permissions.decorator';

// PHASE 11EE — MOCKED specs (recording fakes, no PostgreSQL). They prove the wiring and query shapes.

describe('ensureOrderPlatform / findPlatformDuplicate (11EE)', () => {
  it('upserts by the NORMALISED key, so "Daraz" and " daraz " resolve to the same platform', async () => {
    const calls: any[] = [];
    const tx: any = { orderPlatform: { upsert: async (a: any) => (calls.push(a), { id: 'p1', key: a.where.key, name: a.create.name }) } };
    await ensureOrderPlatform(tx, 'Daraz');
    await ensureOrderPlatform(tx, '  daraz ');
    expect(calls.map((c) => c.where.key)).toEqual(['daraz', 'daraz']);
    expect(calls[0].update).toEqual({});
  });

  it('returns null for an unusable name and for a client without the model (legacy behaviour kept)', async () => {
    expect(await ensureOrderPlatform({ orderPlatform: { upsert: jest.fn() } }, '   ')).toBeNull();
    expect(await ensureOrderPlatform({}, 'Daraz')).toBeNull();
  });

  it('the duplicate lookup matches the stored identity AND legacy rows with a different letter case', async () => {
    const seen: any[] = [];
    const tx: any = { order: { findFirst: async (a: any) => (seen.push(a), null) } };
    await findPlatformDuplicate(tx, { id: 'p1', key: 'daraz', name: 'Daraz' }, 'DZ-1');
    expect(seen[0].where.OR).toEqual([
      { platformId: 'p1', platformOrderId: 'DZ-1' },
      { importSource: { equals: 'Daraz', mode: 'insensitive' }, externalOrderId: 'DZ-1' },
    ]);
  });

  it('recognises both unique-index hits as an external-order conflict, but not an order-number collision', () => {
    expect(isPlatformIdentityConflict({ meta: { target: ['platformId', 'platformOrderId'] } })).toBe(true);
    expect(isPlatformIdentityConflict({ meta: { target: ['importSource', 'externalOrderId'] } })).toBe(true);
    expect(isPlatformIdentityConflict({ meta: { target: ['orderNumber'] } })).toBe(false);
  });
});

describe('third-party create writes one platform identity (11EE)', () => {
  const normalized: any = {
    sourceName: 'daraz', sourcePlatform: 'OTHER', sourceUrl: null, externalOrderId: 'DZ-1', customerName: 'A', customerPhone: '01712345678',
    customerEmail: null, shippingAddress: 'Road 1, Dhaka', shippingAddressSnapshot: null, externalStatus: null, externalPaymentStatus: null,
    paymentMethod: null, lines: [{ productVariationId: 'v1', sku: 'S1', quantity: 1, unitPrice: 100 }],
    totals: { subtotal: 100, discountAmount: 0, deliveryCharge: 0, total: 100 },
  };
  function build(opts: { existing?: (where: any) => any } = {}) {
    const created: any[] = [];
    const tx: any = {
      orderPlatform: { upsert: async () => ({ id: 'p1', key: 'daraz', name: 'Daraz' }) },
      order: {
        findFirst: async (a: any) => opts.existing?.(a.where) ?? null,
        create: async (a: any) => (created.push(a.data), { id: 'o1' }),
      },
      orderEvent: { create: async () => ({ id: 'e1' }) },
    };
    const prisma: any = { $transaction: async (cb: any) => cb(tx) };
    const svc: any = new OrderCrudService(prisma, {} as any, undefined as any, {} as any);
    svc.resolveLines = async () => [{ id: 'v1', productId: 'p', sku: 'S1' }];
    svc.itemRows = () => [];
    svc.resolveStore = async () => null;
    svc.allocateNumber = async () => ({ orderNumber: 'BK-1', source: 'GENERATED', externalOrderNumber: null });
    return { svc, created };
  }

  it('stores platformId, platformOrderId and the canonical platform name', async () => {
    const { svc, created } = build();
    await svc.persistThirdParty(normalized, 'admin1');
    expect(created[0]).toMatchObject({ platformId: 'p1', platformOrderId: 'DZ-1', importSource: 'Daraz', sourceName: 'Daraz', externalOrderId: 'DZ-1' });
  });

  it('a case-variant duplicate of an existing external order is refused and nothing is created', async () => {
    const { svc, created } = build({ existing: (w) => (w.OR ? { orderNumber: 'BK-OLD' } : null) });
    await expect(svc.persistThirdParty(normalized, 'admin1')).rejects.toBeInstanceOf(DuplicateThirdPartyOrderError);
    expect(created).toHaveLength(0);
  });
});

describe('OrderPlatformService (11EE)', () => {
  const live = { id: 'o1', orderNumber: 'BK-1', status: 'PENDING', paymentStatus: 'UNPAID', deletedAt: null, importSource: 'Daraz', externalOrderId: 'DZ-1', creationChannel: 'THIRD_PARTY' };
  const svc = (order: any, platform: any = { id: 'p1', key: 'daraz', name: 'Daraz' }) => {
    const seen: any[] = [];
    const prisma: any = { orderPlatform: { findUnique: async () => platform }, order: { findFirst: async (a: any) => (seen.push(a), order) } };
    return { s: new OrderPlatformService(prisma), seen };
  };

  it('finds a live third-party order by platform + platform order id and returns its unified identity', async () => {
    const { s } = svc(live);
    const r: any = await s.lookup(' DARAZ ', 'DZ-1');
    expect(r.found).toBe(true);
    expect(r.order.identity).toMatchObject({ platformName: 'Daraz', platformOrderId: 'DZ-1', orderNumber: 'BK-1' });
  });

  it('a Bikubuy order is looked up by internal order number only (platform "Bikubuy")', async () => {
    const { s, seen } = svc({ ...live, importSource: null, creationChannel: null });
    await s.lookup('bikubuy', 'BK-1');
    expect(seen[0].where).toEqual({ importSource: null, platformId: null, orderNumber: 'BK-1' });
  });

  it('a deleted order is reported only as "exists but deleted" (no id, no details)', async () => {
    const { s } = svc({ ...live, deletedAt: new Date() });
    expect(await s.lookup('Daraz', 'DZ-1')).toEqual({ found: true, deleted: true });
  });

  it('not found, and missing inputs are a 400', async () => {
    expect(await svc(null).s.lookup('Daraz', 'NOPE')).toEqual({ found: false });
    await expect(svc(null).s.lookup('', 'x')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc(null).s.lookup('Daraz', '  ')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('list merges registered platforms, legacy source names and the Bikubuy store without duplicates', async () => {
    const prisma: any = {
      orderPlatform: { findMany: async () => [{ key: 'daraz', name: 'Daraz', type: 'MARKETPLACE', isSystem: false, isActive: true, _count: { orders: 2 } }] },
      order: {
        groupBy: async () => [{ importSource: 'daraz', _count: { _all: 3 } }, { importSource: 'Pickaboo', _count: { _all: 1 } }],
        count: async () => 10,
      },
    };
    const { data } = await new OrderPlatformService(prisma).list();
    expect(data.map((d: any) => d.key).sort()).toEqual(['bikubuy', 'daraz', 'pickaboo']);
    expect(data.find((d: any) => d.key === 'daraz')).toMatchObject({ registered: true, orderCount: 3 });
    expect(data.find((d: any) => d.key === 'pickaboo')).toMatchObject({ registered: false });
    expect(data.find((d: any) => d.key === 'bikubuy')).toMatchObject({ isSystem: true, orderCount: 10 });
  });
});

describe('identity routes wiring (11EE)', () => {
  const perms = (fn: string) => Reflect.getMetadata(PERMISSIONS_KEY, (OrdersController.prototype as any)[fn]);
  it('both routes need only orders.view (no new permission key) and are declared before ":id"', () => {
    expect(perms('listPlatforms')).toEqual(['orders.view']);
    expect(perms('lookupIdentity')).toEqual(['orders.view']);
    const names = Object.getOwnPropertyNames(OrdersController.prototype);
    expect(names.indexOf('listPlatforms')).toBeLessThan(names.indexOf('findOne'));
    expect(names.indexOf('lookupIdentity')).toBeLessThan(names.indexOf('findOne'));
    expect(Reflect.getMetadata('path', (OrdersController.prototype as any).lookupIdentity)).toBe('identity');
  });
});
