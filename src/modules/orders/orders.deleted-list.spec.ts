/* eslint-disable @typescript-eslint/no-explicit-any */
import { OrdersService } from './orders.service';
import { OrdersController } from './orders.controller';
import { OrderPlatformService } from './platform/order-platform.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';

// PHASE 11ED-A — deleted-order visibility. MOCKED: a recording fake stands in for Prisma, so this proves the WHERE
// clauses and the controller wiring, not what PostgreSQL returns.
function svc() {
  const calls: any[] = [];
  const prisma: any = { order: { findMany: async (a: any) => (calls.push(a), []), count: async () => 0 } };
  return { s: new OrdersService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any), calls };
}

describe('deleted orders: normal list vs deleted list (11ED-A)', () => {
  it('the normal list excludes deleted orders (deletedAt = null)', async () => {
    const { s, calls } = svc();
    await s.findAll({});
    expect(calls[0].where.deletedAt).toBeNull();
  });

  it("deleted: 'only' lists ONLY deleted orders (deletedAt not null)", async () => {
    const { s, calls } = svc();
    await s.findAll({ deleted: 'only' });
    expect(calls[0].where.deletedAt).toEqual({ not: null });
  });

  it('the deleted list selects the deletion date, deleter id and reason', async () => {
    const { s, calls } = svc();
    await s.findAll({ deleted: 'only' });
    expect(calls[0].select ?? calls[0].include).toBeDefined();
    const shape = JSON.stringify(calls[0].select ?? calls[0].include);
    expect(shape).toContain('deletedAt');
    expect(shape).toContain('deleteReason');
  });

  it('GET /orders ignores any ?deleted= switch: the controller never asks the service for deleted orders', async () => {
    const seen: any[] = [];
    const ctrl = new OrdersController({ findAll: async (p: any) => (seen.push(p), { data: [] }) } as any, {} as any, {} as any, {} as any, new OrderPlatformService(new PrismaService()));
    await (ctrl as any).findAll(1, 20, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'only');
    expect(seen[0].deleted).toBeUndefined();
  });

  it('GET /orders/deleted always asks for deleted: "only"', async () => {
    const seen: any[] = [];
    const ctrl = new OrdersController({ findAll: async (p: any) => (seen.push(p), { data: [] }) } as any, {} as any, {} as any, {} as any, new OrderPlatformService(new PrismaService()));
    await ctrl.findDeleted(1, 20, 'rahim');
    expect(seen[0]).toMatchObject({ deleted: 'only', search: 'rahim' });
  });

  it('a soft-deleted order is never returned to customers or by guest tracking (queries carry deletedAt = null)', async () => {
    const found: any[] = [];
    const prisma: any = {
      order: {
        findMany: async (a: any) => (found.push(a), []),
        findFirst: async (a: any) => (found.push(a), null),
        count: async (a: any) => (found.push(a), 0),
      },
    };
    const s: any = new OrdersService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    await s.findByCustomer('c1', {});
    await expect(s.findMyOrder('c1', 'o1')).rejects.toBeDefined();
    await s.trackOrder('BK-1', '017').catch(() => undefined);
    for (const a of found) expect(JSON.stringify(a.where)).toContain('"deletedAt":null');
  });
});

describe('deleted list shows who deleted (11ED-A)', () => {
  it("resolves deletedBy names in one batched lookup and only for the deleted list", async () => {
    const userCalls: any[] = [];
    const rows = [
      { id: 'o1', deletedAt: new Date(), deletedById: 'u1', deleteReason: 'dup' },
      { id: 'o2', deletedAt: new Date(), deletedById: 'u1', deleteReason: null },
      { id: 'o3', deletedAt: new Date(), deletedById: 'gone', deleteReason: null },
    ];
    const prisma: any = {
      order: { findMany: async () => rows, count: async () => 3 },
      user: { findMany: async (a: any) => (userCalls.push(a), [{ id: 'u1', name: 'Rahim Admin' }]) },
    };
    const s = new OrdersService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const res: any = await s.findAll({ deleted: 'only' });
    expect(userCalls).toHaveLength(1);
    expect(userCalls[0].where.id.in.sort()).toEqual(['gone', 'u1']);
    expect(res.data.map((r: any) => r.deletedByName)).toEqual(['Rahim Admin', 'Rahim Admin', null]);
    userCalls.length = 0;
    await s.findAll({});
    expect(userCalls).toHaveLength(0);
  });
});

describe('RBAC wiring of delete / restore / deleted list (11ED-A)', () => {
  const perms = (fn: string) => Reflect.getMetadata(PERMISSIONS_KEY, (OrdersController.prototype as any)[fn]) as string[];

  it('delete needs orders.delete; restore needs orders.restore; each is its own key', () => {
    expect(perms('remove')).toEqual(['orders.delete']);
    expect(perms('restore')).toEqual(['orders.restore']);
  });

  it('the deleted list needs restore or delete permission, NOT plain orders.view', () => {
    expect(perms('findDeleted')).toEqual(['orders.restore', 'orders.delete']);
    expect(perms('findDeleted')).not.toContain('orders.view');
    expect(perms('findAll')).toEqual(['orders.view']);
  });

  it("'/orders/deleted' is declared before '/orders/:id' so it is not swallowed as an id", () => {
    const names = Object.getOwnPropertyNames(OrdersController.prototype);
    expect(names.indexOf('findDeleted')).toBeGreaterThan(-1);
    expect(names.indexOf('findDeleted')).toBeLessThan(names.indexOf('findOne'));
    expect(Reflect.getMetadata('path', (OrdersController.prototype as any).findDeleted)).toBe('deleted');
  });
});
