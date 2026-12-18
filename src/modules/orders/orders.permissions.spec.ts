import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { ALL_PERMISSIONS_KEY, PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';
import { OrdersController } from './orders.controller';
import { OrdersBulkController } from './orders-bulk.controller';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSION_CATALOG } from '../rbac/permission-catalog';

// Order CRUD permission control. Authorization is enforced on the server by the global PermissionsGuard; the
// frontend only hides controls. These tests read the REAL decorators on the real controllers, so a route that
// loses or weakens its permission fails here.

const SRC = join(process.cwd(), 'src/modules/orders');

// Minimal ExecutionContext for a controller handler, with a fake permission source holding exactly `owned`.
function runGuard(controller: any, handlerName: string, owned: string[]) {
  const perms: any = {
    userHasAnyPermission: async (_u: string, keys: string[]) => keys.some((k) => owned.includes(k)),
  };
  const guard = new PermissionsGuard(new Reflector(), perms);
  const ctx: any = {
    getHandler: () => controller.prototype[handlerName],
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u1' } }) }),
  };
  return guard.canActivate(ctx);
}

describe('order permission keys exist and are Staff-safe', () => {
  const keys = PERMISSION_CATALOG.map((p) => p.key);
  it('catalog has the granular order keys', () => {
    for (const k of ['orders.view', 'orders.create', 'orders.update', 'orders.cancel', 'orders.delete', 'orders.bulk_update']) {
      expect(keys).toContain(k);
    }
  });
  it('catalog keys are unique', () => {
    expect(new Set(keys).size).toBe(keys.length);
  });
  it('Staff gets neither delete nor bulk by default, nor create/cancel/refund', () => {
    const staff = DEFAULT_ROLE_PERMISSIONS['staff'] as string[];
    for (const k of ['orders.delete', 'orders.bulk_update', 'orders.create', 'orders.update', 'orders.cancel', 'orders.refund', 'orders.force_process']) {
      expect(staff).not.toContain(k);
    }
  });
  it('Super Admin keeps everything (wildcard) and the default Admin role carries the new keys', () => {
    expect(DEFAULT_ROLE_PERMISSIONS['super-admin']).toBe('*');
    const admin = DEFAULT_ROLE_PERMISSIONS['admin'] as string[];
    expect(admin).toContain('orders.delete');
    expect(admin).toContain('orders.bulk_update');
  });
  it('the migration grants the new keys to super-admin and admin only, never to staff', () => {
    const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261231010000_order_delete_bulk_permissions/migration.sql'), 'utf8');
    expect(sql).toMatch(/'orders\.delete'/);
    expect(sql).toMatch(/'orders\.bulk_update'/);
    expect(sql).toMatch(/r\."slug" IN \('super-admin', 'admin'\)/);
    expect(sql).not.toMatch(/'staff'/);
  });
});

describe('every admin order route declares a permission', () => {
  it('OrdersController: each @Roles() route also has @RequirePermissions()', () => {
    const src = readFileSync(join(SRC, 'orders.controller.ts'), 'utf8');
    const re = /((?:\s*@[A-Za-z]+\([^)]*\)\n)+)\s*(?:async\s+)?([a-zA-Z]+)\(/g;
    let m: RegExpExecArray | null;
    let adminRoutes = 0;
    while ((m = re.exec(src))) {
      if (!/@(Get|Post|Patch|Put|Delete)\(/.test(m[1]) || !/@Roles\(/.test(m[1])) continue;
      adminRoutes++;
      expect(`${m[2]}: ${/@RequirePermissions\(/.test(m[1])}`).toBe(`${m[2]}: true`);
    }
    expect(adminRoutes).toBeGreaterThanOrEqual(10);
  });
});

describe('server-side enforcement through the real PermissionsGuard', () => {
  it('DELETE /orders/:id needs orders.delete (orders.cancel no longer deletes)', async () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, OrdersController.prototype.remove)).toEqual(['orders.delete']);
    await expect(runGuard(OrdersController, 'remove', ['orders.cancel', 'orders.update', 'orders.view'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(OrdersController, 'remove', ['orders.delete'])).resolves.toBe(true);
  });

  it('creating an order needs orders.create', async () => {
    for (const h of ['createAsAdmin', 'previewAsAdmin', 'searchProducts']) {
      await expect(runGuard(OrdersController, h, ['orders.view', 'orders.update'])).rejects.toBeInstanceOf(ForbiddenException);
      await expect(runGuard(OrdersController, h, ['orders.create'])).resolves.toBe(true);
    }
  });

  it('viewing the list, a detail and the history needs orders.view', async () => {
    for (const h of ['findAll', 'findOne', 'history']) {
      await expect(runGuard(OrdersController, h, ['orders.update', 'orders.create'])).rejects.toBeInstanceOf(ForbiddenException);
      await expect(runGuard(OrdersController, h, ['orders.view'])).resolves.toBe(true);
    }
  });

  it('editing an order needs orders.update', async () => {
    await expect(runGuard(OrdersController, 'update', ['orders.view', 'orders.create'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(OrdersController, 'update', ['orders.update'])).resolves.toBe(true);
  });

  it('a role with no order permission at all is refused everywhere', async () => {
    for (const h of ['findAll', 'findOne', 'update', 'remove', 'createAsAdmin', 'updateStatus', 'updatePaymentStatus', 'history']) {
      await expect(runGuard(OrdersController, h, ['products.view', 'inventory.view'])).rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it('bulk status needs orders.bulk_update AND one status permission (ALL-of + any-of)', async () => {
    expect(Reflect.getMetadata(ALL_PERMISSIONS_KEY, OrdersBulkController.prototype.advanceStatus)).toEqual(['orders.bulk_update']);
    // Staff-like: status permissions only, no bulk key -> refused
    await expect(runGuard(OrdersBulkController, 'advanceStatus', ['orders.process', 'orders.ship'])).rejects.toBeInstanceOf(ForbiddenException);
    // bulk key only, no status permission -> refused
    await expect(runGuard(OrdersBulkController, 'advanceStatus', ['orders.bulk_update'])).rejects.toBeInstanceOf(ForbiddenException);
    // both -> allowed
    await expect(runGuard(OrdersBulkController, 'advanceStatus', ['orders.bulk_update', 'orders.process'])).resolves.toBe(true);
  });

  it('the refusal is an ordinary 403 PERMISSION_DENIED (not the session-clearing ROLE_NOT_ALLOWED)', async () => {
    const err: any = await runGuard(OrdersController, 'remove', []).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(String(err.message)).toMatch(/PERMISSION_DENIED/);
    expect(String(err.message)).not.toMatch(/ROLE_NOT_ALLOWED/);
  });
});

// PHASE 11CC — soft delete / restore / pricing permissions
describe('11CC permissions: restore and pricing edits are never granted to Staff by default', () => {
  const keys = PERMISSION_CATALOG.map((p) => p.key);
  it('the catalog has orders.restore and orders.edit_pricing', () => {
    expect(keys).toContain('orders.restore');
    expect(keys).toContain('orders.edit_pricing');
  });
  it('Staff gets neither; Admin carries both; Super Admin is the wildcard', () => {
    const staff = DEFAULT_ROLE_PERMISSIONS['staff'] as string[];
    const admin = DEFAULT_ROLE_PERMISSIONS['admin'] as string[];
    for (const k of ['orders.restore', 'orders.edit_pricing', 'orders.delete']) {
      expect(staff).not.toContain(k);
      expect(admin).toContain(k);
    }
    expect(DEFAULT_ROLE_PERMISSIONS['super-admin']).toBe('*');
  });
  it('the 11CC migration is additive, grants only super-admin/admin and never staff', () => {
    const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20270107010000_order_soft_delete_restore/migration.sql'), 'utf8');
    expect(sql).toMatch(/'orders\.restore'/);
    expect(sql).toMatch(/'orders\.edit_pricing'/);
    expect(sql).toMatch(/r\."slug" IN \('super-admin', 'admin'\)/);
    expect(sql).not.toMatch(/'staff'/);
    expect(sql).not.toMatch(/DROP |DELETE FROM|ALTER COLUMN|SET NOT NULL/i);
    expect(sql).toMatch(/ADD COLUMN "deletedAt" TIMESTAMP\(3\)/);
  });
  it('POST /orders/:id/restore needs orders.restore (orders.delete / orders.update do not restore)', async () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, OrdersController.prototype.restore)).toEqual(['orders.restore']);
    await expect(runGuard(OrdersController, 'restore', ['orders.delete', 'orders.update', 'orders.view'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(OrdersController, 'restore', ['orders.restore'])).resolves.toBe(true);
  });
  it('DELETE /orders/:id still needs orders.delete (and orders.restore alone does not delete)', async () => {
    await expect(runGuard(OrdersController, 'remove', ['orders.restore'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(OrdersController, 'remove', ['orders.delete'])).resolves.toBe(true);
  });
  it('the order model keeps no hard-delete path: the service never calls order.delete / deleteMany', () => {
    const src = readFileSync(join(SRC, 'orders.service.ts'), 'utf8');
    expect(src).not.toMatch(/\.order\.delete(Many)?\(/);
    expect(src).not.toMatch(/orderEvent\.(delete|deleteMany|update|updateMany)\(/);
  });
});
