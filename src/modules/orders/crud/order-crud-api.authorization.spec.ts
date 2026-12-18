import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../../../common/guards/permissions.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { ALL_PERMISSIONS_KEY, PERMISSIONS_KEY } from '../../../common/decorators/require-permissions.decorator';
import { ROLES_KEY } from '../../../common/decorators/roles.decorator';
import { PermissionsService } from '../../rbac/permissions.service';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSION_CATALOG } from '../../rbac/permission-catalog';
import { OrdersWebsiteController } from './orders-website.controller';
import { OrdersThirdPartyController } from './orders-third-party.controller';
import { OrdersController } from '../orders.controller';

// PHASE 11EB - authorization of the order CRUD APIs through the REAL guards (RolesGuard, PermissionsGuard,
// PermissionsService incl. the Super Admin "isSystem role = every ACTIVE permission row" rule) and the REAL
// controller decorators. Faked: the database (the two Prisma calls PermissionsService makes) and Redis.

type FakeRole = { isActive?: boolean; isSystem?: boolean; keys: string[] };
type FakeUser = { legacy: 'SUPER_ADMIN' | 'ADMIN' | 'STAFF' | 'CUSTOMER'; roles: FakeRole[] };
const ALL_KEYS = PERMISSION_CATALOG.map((p) => p.key);

function world(users: Record<string, FakeUser>, activeKeys: string[] = ALL_KEYS) {
  const active = new Set(activeKeys);
  const prisma: any = {
    rbacUserRole: {
      findMany: async ({ where }: any) =>
        users[where.userId].roles
          .filter((r) => r.isActive !== false)
          .map((r) => ({ role: { isSystem: !!r.isSystem, rolePermissions: r.keys.filter((k) => active.has(k)).map((key) => ({ permission: { key } })) } })),
    },
    rbacPermission: { findMany: async () => [...active].map((key) => ({ key })) },
  };
  const store = new Map<string, unknown>();
  const redis: any = { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: unknown) => void store.set(k, v), del: async (k: string) => void store.delete(k) };
  const permissions = new PermissionsService(prisma, redis);
  const reflector = new Reflector();
  const rolesGuard = new RolesGuard(reflector);
  const permissionsGuard = new PermissionsGuard(reflector, permissions);
  const call = async (controller: any, handler: string, userId: string) => {
    const ctx: any = {
      getHandler: () => controller.prototype[handler],
      getClass: () => controller,
      switchToHttp: () => ({ getRequest: () => ({ user: { id: userId, role: users[userId].legacy } }) }),
    };
    rolesGuard.canActivate(ctx); // same order as app.module.ts: RolesGuard, then PermissionsGuard
    return permissionsGuard.canActivate(ctx);
  };
  return { call };
}

const STATUS_ANY = ['orders.process', 'orders.ship', 'orders.deliver', 'orders.cancel', 'orders.return', 'orders.refund', 'orders.update'];
type Route = { c: any; h: string; any?: string[]; all?: string[] };
const W = OrdersWebsiteController;
const T = OrdersThirdPartyController;
const ROUTES: Route[] = [
  { c: W, h: 'create', any: ['orders.create'] },
  { c: W, h: 'list', any: ['orders.view'] },
  { c: W, h: 'findOne', any: ['orders.view'] },
  { c: W, h: 'update', any: ['orders.update'] },
  { c: W, h: 'updateItems', any: ['orders.update'] },
  { c: W, h: 'updateStatus', any: STATUS_ANY },
  { c: W, h: 'updatePaymentStatus', any: ['orders.update', 'orders.deliver'] },
  { c: T, h: 'create', all: ['orders.import'] },
  { c: T, h: 'createBulk', all: ['orders.import'] },
  { c: T, h: 'list', any: ['orders.view'] },
  { c: T, h: 'findOne', any: ['orders.view'] },
  { c: T, h: 'update', any: ['orders.update'] },
  { c: T, h: 'updateStatus', any: STATUS_ANY },
  { c: T, h: 'updatePaymentStatus', any: ['orders.update', 'orders.deliver'] },
];
const id = (r: Route) => `${r.c.name}.${r.h}`;
const permits = (r: Route, owned: string[]) =>
  (r.any ? r.any.some((k) => owned.includes(k)) : true) && (r.all ? r.all.every((k) => owned.includes(k)) : true);
async function denial(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  return null;
}
const handlersOf = (c: any) => Object.getOwnPropertyNames(c.prototype).filter((n) => n !== 'constructor' && typeof c.prototype[n] === 'function');

describe('decorators on the new controllers', () => {
  it('every handler is covered by the table below (a new unguarded route cannot slip in)', () => {
    for (const c of [W, T]) expect(handlersOf(c).sort()).toEqual(ROUTES.filter((r) => r.c === c).map((r) => r.h).sort());
  });
  it.each(ROUTES.map((r) => [id(r), r]))('%s carries Roles(SUPER_ADMIN, ADMIN, STAFF) and exactly the documented permission', (_n, r: any) => {
    const fn = r.c.prototype[r.h];
    expect(Reflect.getMetadata(ROLES_KEY, fn)).toEqual(['SUPER_ADMIN', 'ADMIN', 'STAFF']);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, fn)).toEqual(r.any);
    expect(Reflect.getMetadata(ALL_PERMISSIONS_KEY, fn)).toEqual(r.all);
  });
});

describe('default Staff role', () => {
  const staffKeys = DEFAULT_ROLE_PERMISSIONS['staff'] as string[];
  it.each(ROUTES.map((r) => [id(r), r]))('%s', async (_n, r: any) => {
    const w = world({ s: { legacy: 'STAFF', roles: [{ keys: staffKeys }] } });
    const err = await denial(w.call(r.c, r.h, 's'));
    if (permits(r, staffKeys)) expect(err).toBeNull();
    else {
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(String(err!.message)).toMatch(/PERMISSION_DENIED/);
      expect(String(err!.message)).not.toMatch(/ROLE_NOT_ALLOWED/);
    }
  });
  it('can read and move orders (view + process/ship) but cannot create, import, edit or record payments', async () => {
    const w = world({ s: { legacy: 'STAFF', roles: [{ keys: staffKeys }] } });
    for (const [c, h] of [[W, 'list'], [W, 'findOne'], [W, 'updateStatus'], [T, 'list'], [T, 'findOne'], [T, 'updateStatus']] as any) {
      await expect(w.call(c, h, 's')).resolves.toBe(true);
    }
    for (const [c, h] of [[W, 'create'], [W, 'update'], [W, 'updateItems'], [W, 'updatePaymentStatus'], [T, 'create'], [T, 'createBulk'], [T, 'update'], [T, 'updatePaymentStatus']] as any) {
      expect(await denial(w.call(c, h, 's'))).toBeInstanceOf(ForbiddenException);
    }
  });
});

describe('a role holding exactly one permission can use exactly the routes that permission opens', () => {
  for (const granted of ['orders.view', 'orders.create', 'orders.update', 'orders.import', 'orders.deliver', 'orders.edit_pricing', 'orders.delete', 'orders.restore']) {
    it(`only ${granted}`, async () => {
      const w = world({ u: { legacy: 'STAFF', roles: [{ keys: [granted] }] } });
      for (const r of ROUTES) {
        const err = await denial(w.call(r.c, r.h, 'u'));
        if (permits(r, [granted])) expect(err).toBeNull();
        else expect(err).toBeInstanceOf(ForbiddenException);
      }
    });
  }
});

describe('the two creation APIs cannot be swapped', () => {
  it('orders.create + orders.update (no orders.import) cannot create a third-party order, singly or in bulk', async () => {
    const w = world({ u: { legacy: 'ADMIN', roles: [{ keys: ['orders.view', 'orders.create', 'orders.update', 'orders.edit_pricing'] }] } });
    expect(await denial(w.call(T, 'create', 'u'))).toBeInstanceOf(ForbiddenException);
    expect(await denial(w.call(T, 'createBulk', 'u'))).toBeInstanceOf(ForbiddenException);
    await expect(w.call(W, 'create', 'u')).resolves.toBe(true);
  });
  it('orders.import alone cannot create a website order or edit any order', async () => {
    const w = world({ u: { legacy: 'ADMIN', roles: [{ keys: ['orders.import'] }] } });
    await expect(w.call(T, 'create', 'u')).resolves.toBe(true);
    for (const [c, h] of [[W, 'create'], [W, 'update'], [T, 'update'], [T, 'list']] as any) {
      expect(await denial(w.call(c, h, 'u'))).toBeInstanceOf(ForbiddenException);
    }
  });
});

describe('Admin, Super Admin and account-tier gate', () => {
  it('default Admin can use every route', async () => {
    const w = world({ a: { legacy: 'ADMIN', roles: [{ keys: DEFAULT_ROLE_PERMISSIONS['admin'] as string[] }] } });
    for (const r of ROUTES) await expect(w.call(r.c, r.h, 'a')).resolves.toBe(true);
  });
  it('Super Admin (system role, nothing attached) can use every route', async () => {
    const w = world({ sa: { legacy: 'SUPER_ADMIN', roles: [{ isSystem: true, keys: [] }] } });
    for (const r of ROUTES) await expect(w.call(r.c, r.h, 'sa')).resolves.toBe(true);
  });
  it('a deactivated permission row is denied even for Super Admin, the others still pass', async () => {
    const w = world({ sa: { legacy: 'SUPER_ADMIN', roles: [{ isSystem: true, keys: [] }] } }, ALL_KEYS.filter((k) => k !== 'orders.import'));
    expect(await denial(w.call(T, 'create', 'sa'))).toBeInstanceOf(ForbiddenException);
    await expect(w.call(T, 'update', 'sa')).resolves.toBe(true);
  });
  it('a CUSTOMER token is rejected with ROLE_NOT_ALLOWED on every route', async () => {
    const w = world({ c: { legacy: 'CUSTOMER', roles: [{ isSystem: true, keys: [] }] } });
    for (const r of ROUTES) {
      const err = await denial(w.call(r.c, r.h, 'c'));
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(String(err!.message)).toMatch(/ROLE_NOT_ALLOWED/);
    }
  });
  it('revoking a permission takes effect once the cache is invalidated', async () => {
    const role: FakeRole = { keys: ['orders.import'] };
    const users = { u: { legacy: 'STAFF' as const, roles: [role] } };
    const store = new Map<string, unknown>();
    const prisma: any = {
      rbacUserRole: { findMany: async () => [{ role: { isSystem: false, rolePermissions: role.keys.map((key) => ({ permission: { key } })) } }] },
      rbacPermission: { findMany: async () => ALL_KEYS.map((key) => ({ key })) },
    };
    const redis: any = { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: unknown) => void store.set(k, v), del: async (k: string) => void store.delete(k) };
    const perms = new PermissionsService(prisma, redis);
    const guard = new PermissionsGuard(new Reflector(), perms);
    const ctx: any = { getHandler: () => T.prototype.create, getClass: () => T, switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u', role: users.u.legacy } }) }) };
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    role.keys = [];
    await perms.invalidateForUser('u');
    expect(await denial(guard.canActivate(ctx))).toBeInstanceOf(ForbiddenException);
  });
});

describe('existing APIs are untouched and the new routes cannot be shadowed', () => {
  const mod = readFileSync(join(process.cwd(), 'src/modules/orders/orders.module.ts'), 'utf8');
  const controllers = mod.slice(mod.indexOf('controllers: ['), mod.indexOf('providers: ['));
  it('both new controllers are registered before OrdersController (so orders/website is never captured by orders/:id)', () => {
    const at = (n: string) => controllers.indexOf(`    ${n},`);
    expect(at('OrdersWebsiteController')).toBeGreaterThan(-1);
    expect(at('OrdersThirdPartyController')).toBeGreaterThan(-1);
    expect(at('OrdersWebsiteController')).toBeLessThan(at('OrdersController'));
    expect(at('OrdersThirdPartyController')).toBeLessThan(at('OrdersController'));
  });
  it('OrderCrudService is provided', () => {
    expect(mod).toMatch(/providers:[\s\S]*OrderCrudService/);
  });
  it('the existing /orders routes keep their permissions (storefront checkout stays public, admin create / update / status unchanged)', () => {
    const O = OrdersController as any;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, O.prototype.createAsAdmin)).toEqual(['orders.create']);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, O.prototype.update)).toEqual(['orders.update']);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, O.prototype.updateItems)).toEqual(['orders.update']);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, O.prototype.updateStatus)).toEqual(STATUS_ANY);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, O.prototype.updatePaymentStatus)).toEqual(['orders.update', 'orders.deliver']);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, O.prototype.create)).toBeUndefined(); // POST /orders: public checkout
  });
});
