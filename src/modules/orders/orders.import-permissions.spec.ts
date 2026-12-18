import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Reflector } from '@nestjs/core';
import { ForbiddenException } from '@nestjs/common';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { OrderImportController } from './import/order-import.controller';
import { OrdersController } from './orders.controller';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSION_CATALOG } from '../rbac/permission-catalog';

// Reads the REAL decorators of the real controllers (same approach as orders.permissions.spec.ts).
function runGuard(controller: any, handler: string, owned: string[]) {
  const perms: any = {
    userHasAnyPermission: async (_u: string, keys: string[]) => keys.some((k) => owned.includes(k)),
  };
  const guard = new PermissionsGuard(new Reflector(), perms);
  const ctx: any = {
    getHandler: () => controller.prototype[handler],
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u1' } }) }),
  };
  return guard.canActivate(ctx);
}

describe('orders.import permission', () => {
  it('exists in the catalog and is not a Staff default', () => {
    expect(PERMISSION_CATALOG.map((p) => p.key)).toContain('orders.import');
    expect(DEFAULT_ROLE_PERMISSIONS['staff'] as string[]).not.toContain('orders.import');
    expect(DEFAULT_ROLE_PERMISSIONS['admin'] as string[]).toContain('orders.import');
  });
  it('Staff defaults hold none of the mutating order permissions', () => {
    const staff = DEFAULT_ROLE_PERMISSIONS['staff'] as string[];
    for (const k of ['orders.create', 'orders.update', 'orders.cancel', 'orders.delete', 'orders.bulk_update', 'orders.import', 'orders.export']) {
      expect(staff).not.toContain(k);
    }
  });
  it('the migration is additive and grants only super-admin/admin', () => {
    const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20270101010000_order_import_infrastructure/migration.sql'), 'utf8');
    expect(sql).toMatch(/'orders\.import'/);
    expect(sql).toMatch(/r\."slug" IN \('super-admin', 'admin'\)/);
    expect(sql).toMatch(/CREATE UNIQUE INDEX "orders_importSource_externalOrderId_key"/);
    expect(sql).not.toMatch(/DROP |DELETE FROM|ALTER COLUMN/i);
  });
  const handlers = ['adapters', 'preview', 'list', 'get', 'rows', 'confirm', 'retry', 'discard'];
  it.each(handlers)('import route %s rejects a user without orders.import and allows one with it', async (h) => {
    await expect(runGuard(OrderImportController, h, ['orders.view', 'orders.update', 'orders.bulk_update'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(OrderImportController, h, ['orders.import'])).resolves.toBe(true);
  });
  it('the item-edit route needs orders.update', async () => {
    await expect(runGuard(OrdersController, 'updateItems', ['orders.view'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(OrdersController, 'updateItems', ['orders.update'])).resolves.toBe(true);
  });
  it("'orders/imports' is registered before 'orders/:id' so it cannot be swallowed by it", () => {
    const mod = readFileSync(join(process.cwd(), 'src/modules/orders/orders.module.ts'), 'utf8');
    expect(mod.indexOf('OrderImportController,')).toBeLessThan(mod.indexOf('OrdersController,'));
  });
});
