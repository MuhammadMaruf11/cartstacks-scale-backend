import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { PermissionsService } from '../rbac/permissions.service';
import { RbacController } from '../rbac/rbac.controller';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSION_CATALOG } from '../rbac/permission-catalog';
import { OrdersController } from './orders.controller';
import { OrderImportController } from './import/order-import.controller';

// PHASE 11EA-V — end-to-end authorization of the five order CRUD permissions.
// Real pieces: the controllers' decorators, RolesGuard, PermissionsGuard and PermissionsService (including its
// Super Admin "isSystem role = every ACTIVE permission row" resolution). Faked pieces: the database (a small stateful
// fake of the two Prisma calls PermissionsService makes) and Redis (an in-memory map). Because the database is
// faked, this proves the guard/service/decorator chain, not the SQL itself.

type FakeRole = { isActive?: boolean; isSystem?: boolean; keys: string[] };
type FakeUser = { legacy: 'SUPER_ADMIN' | 'ADMIN' | 'STAFF' | 'CUSTOMER'; roles: FakeRole[] };

const ALL_KEYS = PERMISSION_CATALOG.map((p) => p.key);

function world(users: Record<string, FakeUser>, activeKeys: string[] = ALL_KEYS) {
  const active = new Set(activeKeys);
  const prisma: any = {
    // mirrors the real query: role.isActive = true, permission.isActive = true
    rbacUserRole: {
      findMany: async ({ where }: any) =>
        users[where.userId].roles
          .filter((r) => r.isActive !== false)
          .map((r) => ({
            role: {
              isSystem: !!r.isSystem,
              rolePermissions: r.keys.filter((k) => active.has(k)).map((key) => ({ permission: { key } })),
            },
          })),
    },
    rbacPermission: { findMany: async () => [...active].map((key) => ({ key })) },
  };
  const store = new Map<string, unknown>();
  const redis: any = {
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: unknown) => void store.set(k, v),
    del: async (k: string) => void store.delete(k),
  };
  const permissions = new PermissionsService(prisma, redis);
  const reflector = new Reflector();
  const rolesGuard = new RolesGuard(reflector);
  const permissionsGuard = new PermissionsGuard(reflector, permissions);
  // Same order as app.module.ts: RolesGuard, then PermissionsGuard.
  const call = async (controller: any, handler: string, userId: string) => {
    const ctx: any = {
      getHandler: () => controller.prototype[handler],
      getClass: () => controller,
      switchToHttp: () => ({ getRequest: () => ({ user: { id: userId, role: users[userId].legacy } }) }),
    };
    rolesGuard.canActivate(ctx);
    return permissionsGuard.canActivate(ctx);
  };
  return { call, permissions, users };
}

const IMPORT_HANDLERS = ['template', 'sample', 'adapters', 'preview', 'list', 'get', 'rows', 'confirm', 'retry', 'discard'];
type Route = [any, string];
const ROUTES: Record<string, Route[]> = {
  'orders.create': ['searchProducts', 'previewAsAdmin', 'createAsAdmin'].map((h) => [OrdersController, h] as Route),
  'orders.update': ['update', 'updateItems'].map((h) => [OrdersController, h] as Route),
  'orders.delete': [[OrdersController, 'remove']],
  'orders.restore': [[OrdersController, 'restore']],
  'orders.import': IMPORT_HANDLERS.map((h) => [OrderImportController, h] as Route),
};
const CRUD = Object.keys(ROUTES);
const ALL_ROUTES = CRUD.flatMap((k) => ROUTES[k].map(([c, h]) => ({ key: k, c, h })));

async function denial(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  return null;
}

describe('every CRUD route is declared and covered', () => {
  it.each(ALL_ROUTES.map((r) => `${r.key}:${r.c.name}.${r.h}`))('%s exists on the controller', (id) => {
    const [, ch] = id.split(':');
    const [cn, h] = ch.split('.');
    const c = cn === 'OrdersController' ? OrdersController : OrderImportController;
    expect(typeof (c as any).prototype[h]).toBe('function');
  });
});

describe('Staff (default role) is rejected on every CRUD route', () => {
  const staffKeys = DEFAULT_ROLE_PERMISSIONS['staff'] as string[];
  it.each(ALL_ROUTES.map((r) => `${r.key}:${r.c.name}.${r.h}`))('%s -> 403 PERMISSION_DENIED', async (id) => {
    const w = world({ s: { legacy: 'STAFF', roles: [{ keys: staffKeys }] } });
    const [, ch] = id.split(':');
    const [cn, h] = ch.split('.');
    const c = cn === 'OrdersController' ? OrdersController : OrderImportController;
    const err = await denial(w.call(c, h, 's'));
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(String(err!.message)).toMatch(/PERMISSION_DENIED/);
    expect(String(err!.message)).not.toMatch(/ROLE_NOT_ALLOWED/);
  });

  it('...while the existing Staff workflow routes still work', async () => {
    const w = world({ s: { legacy: 'STAFF', roles: [{ keys: staffKeys }] } });
    await expect(w.call(OrdersController, 'findAll', 's')).resolves.toBe(true);
    await expect(w.call(OrdersController, 'findOne', 's')).resolves.toBe(true);
    await expect(w.call(OrdersController, 'updateStatus', 's')).resolves.toBe(true);
  });
});

describe('a role holding exactly one CRUD key can use that key\'s routes and no other CRUD route', () => {
  for (const granted of CRUD) {
    it(`only ${granted}`, async () => {
      const w = world({ u: { legacy: 'STAFF', roles: [{ keys: [granted] }] } });
      for (const r of ALL_ROUTES) {
        const err = await denial(w.call(r.c, r.h, 'u'));
        if (r.key === granted) expect(err).toBeNull();
        else expect(err).toBeInstanceOf(ForbiddenException);
      }
    });
  }
});

describe('default Admin role', () => {
  const adminKeys = DEFAULT_ROLE_PERMISSIONS['admin'] as string[];
  it('can use every CRUD route', async () => {
    const w = world({ a: { legacy: 'ADMIN', roles: [{ keys: adminKeys }] } });
    for (const r of ALL_ROUTES) await expect(w.call(r.c, r.h, 'a')).resolves.toBe(true);
  });
  it('cannot manage roles, so only a Super Admin can grant or revoke order permissions', async () => {
    const w = world({ a: { legacy: 'ADMIN', roles: [{ keys: adminKeys }] } });
    for (const h of ['createRole', 'updateRole', 'removeRole']) {
      expect(await denial(w.call(RbacController, h, 'a'))).toBeInstanceOf(ForbiddenException);
    }
  });
});

describe('Super Admin wildcard', () => {
  // The '*' in DEFAULT_ROLE_PERMISSIONS is expanded by the seed only. At runtime the wildcard is the isSystem branch of
  // PermissionsService: an active system role resolves to every ACTIVE permission row, whatever is attached to it.
  const sa = (over: Partial<FakeRole> = {}): Record<string, FakeUser> => ({
    sa: { legacy: 'SUPER_ADMIN', roles: [{ isSystem: true, keys: [], ...over }] },
  });

  it('can use every CRUD route even though the system role has NO permissions attached', async () => {
    const w = world(sa());
    for (const r of ALL_ROUTES) await expect(w.call(r.c, r.h, 'sa')).resolves.toBe(true);
  });
  it('can manage roles (grant/revoke)', async () => {
    const w = world(sa());
    for (const h of ['createRole', 'updateRole', 'removeRole']) await expect(w.call(RbacController, h, 'sa')).resolves.toBe(true);
  });
  it('wildcard covers active rows only: a deactivated permission is denied, the others still pass', async () => {
    const w = world(sa(), ALL_KEYS.filter((k) => k !== 'orders.restore'));
    expect(await denial(w.call(OrdersController, 'restore', 'sa'))).toBeInstanceOf(ForbiddenException);
    await expect(w.call(OrdersController, 'remove', 'sa')).resolves.toBe(true);
  });
  it('a permission ROW that does not exist cannot be used even by Super Admin (why the 11EA migration matters)', async () => {
    const missing = world(sa(), ALL_KEYS.filter((k) => k !== 'orders.create'));
    expect(await denial(missing.call(OrdersController, 'createAsAdmin', 'sa'))).toBeInstanceOf(ForbiddenException);
    const present = world(sa(), ALL_KEYS);
    await expect(present.call(OrdersController, 'createAsAdmin', 'sa')).resolves.toBe(true);
  });
  it('a deactivated system role grants nothing', async () => {
    const w = world(sa({ isActive: false }));
    expect(await denial(w.call(OrdersController, 'remove', 'sa'))).toBeInstanceOf(ForbiddenException);
  });
});

describe('legacy account-tier gate still applies first', () => {
  it('a CUSTOMER token is rejected with ROLE_NOT_ALLOWED even if it somehow held every permission', async () => {
    const w = world({ c: { legacy: 'CUSTOMER', roles: [{ isSystem: true, keys: [] }] } });
    const err = await denial(w.call(OrdersController, 'remove', 'c'));
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(String(err!.message)).toMatch(/ROLE_NOT_ALLOWED/);
  });
});

describe('a Super Admin can grant and revoke a CRUD permission by role', () => {
  it('grant -> allowed; revoke (+ cache invalidation) -> denied', async () => {
    const role: FakeRole = { keys: ['orders.view'] };
    const w = world({ u: { legacy: 'STAFF', roles: [role] } });
    expect(await denial(w.call(OrdersController, 'restore', 'u'))).toBeInstanceOf(ForbiddenException);

    role.keys = ['orders.view', 'orders.restore']; // grant
    await w.permissions.invalidateForUser('u');
    await expect(w.call(OrdersController, 'restore', 'u')).resolves.toBe(true);

    role.keys = ['orders.view']; // revoke
    await w.permissions.invalidateForUser('u');
    expect(await denial(w.call(OrdersController, 'restore', 'u'))).toBeInstanceOf(ForbiddenException);
  });
});
