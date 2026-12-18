/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSION_CATALOG } from '../rbac/permission-catalog';
import { CheckoutRecoveryController, IncompleteCheckoutController } from './incomplete-checkout.controller';

// RBAC for incomplete-checkout recovery. The REAL decorators on the REAL controllers go through the REAL PermissionsGuard.
function runGuard(controller: any, handler: string, owned: string[]) {
  const perms: any = { userHasAnyPermission: async (_u: string, keys: string[]) => keys.some((k) => owned.includes(k)) };
  const guard = new PermissionsGuard(new Reflector(), perms);
  const ctx: any = {
    getHandler: () => controller.prototype[handler],
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u1' } }) }),
  };
  return guard.canActivate(ctx);
}

const VIEW = 'incomplete_checkouts.view';
const MANAGE = 'incomplete_checkouts.manage';
const SEND = 'incomplete_checkouts.send_recovery';
const ADMIN_HANDLERS = ['stats', 'getSettings', 'putSettings', 'list', 'detail', 'send', 'retry', 'disable'];

describe('incomplete-checkout permission keys', () => {
  it('exist in the catalog so the Super Admin can grant/revoke them from the Roles screen', () => {
    const keys = PERMISSION_CATALOG.map((p) => p.key);
    for (const k of [VIEW, MANAGE, SEND]) expect(keys).toContain(k);
  });
  it('Staff gets NONE of them by default; Super Admin keeps everything', () => {
    const staff = DEFAULT_ROLE_PERMISSIONS['staff'] as string[];
    for (const k of [VIEW, MANAGE, SEND]) expect(staff).not.toContain(k);
    expect(DEFAULT_ROLE_PERMISSIONS['super-admin']).toBe('*');
  });
  it('the permissions migration grants them to super-admin and admin only, never staff, and is idempotent', () => {
    const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20270102020000_incomplete_checkout_permissions/migration.sql'), 'utf8');
    for (const k of [VIEW, MANAGE, SEND]) expect(sql).toContain(`'${k}'`);
    expect(sql).toMatch(/r\."slug" IN \('super-admin', 'admin'\)/);
    expect(sql).not.toMatch(/'staff'/);
    expect(sql).toMatch(/ON CONFLICT/);
  });
});

describe('every admin route declares a permission, server-side', () => {
  const expected: Array<[string, string[]]> = [
    ['stats', [VIEW]], ['getSettings', [VIEW]], ['putSettings', [MANAGE]], ['list', [VIEW]], ['detail', [VIEW]],
    ['send', [SEND]], ['retry', [MANAGE]], ['disable', [MANAGE]],
  ];
  it.each(expected)('%s requires %j', (handler, perms) => {
    const fn = (IncompleteCheckoutController.prototype as any)[handler];
    expect(Reflect.getMetadata(PERMISSIONS_KEY, fn)).toEqual(perms);
    expect(Reflect.getMetadata(ROLES_KEY, fn)).toBeDefined();
  });
  it('no admin handler is left without a permission', () => {
    const handlers = Object.getOwnPropertyNames(IncompleteCheckoutController.prototype).filter((n) => n !== 'constructor');
    expect(handlers.sort()).toEqual([...ADMIN_HANDLERS].sort());
    for (const h of handlers) expect(Reflect.getMetadata(PERMISSIONS_KEY, (IncompleteCheckoutController.prototype as any)[h])).toBeDefined();
  });
});

describe('PermissionsGuard on the real routes (direct API requests, frontend hiding is not authorization)', () => {
  it('a role with no incomplete-checkout permission is refused on every route', async () => {
    for (const h of ADMIN_HANDLERS) await expect(runGuard(IncompleteCheckoutController, h, ['orders.view', 'abandoned_carts.manage'])).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('the Phase 10A abandoned_carts.* keys do not unlock these routes', async () => {
    for (const h of ADMIN_HANDLERS) await expect(runGuard(IncompleteCheckoutController, h, ['abandoned_carts.view', 'abandoned_carts.manage', 'abandoned_carts.send_recovery'])).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('view alone cannot send, retry, disable or change settings', async () => {
    for (const h of ['putSettings', 'send', 'retry', 'disable']) await expect(runGuard(IncompleteCheckoutController, h, [VIEW])).rejects.toBeInstanceOf(ForbiddenException);
    for (const h of ['stats', 'list', 'detail', 'getSettings']) await expect(runGuard(IncompleteCheckoutController, h, [VIEW])).resolves.toBe(true);
  });
  it('send_recovery is separate from manage (and from view)', async () => {
    await expect(runGuard(IncompleteCheckoutController, 'send', [MANAGE, VIEW])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(IncompleteCheckoutController, 'send', [SEND])).resolves.toBe(true);
    await expect(runGuard(IncompleteCheckoutController, 'retry', [SEND, VIEW])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(IncompleteCheckoutController, 'retry', [MANAGE])).resolves.toBe(true);
  });
  it('the refusal is an ordinary PERMISSION_DENIED 403', async () => {
    const err: any = await runGuard(IncompleteCheckoutController, 'send', []).catch((e) => e);
    expect(String(err.message)).toMatch(/PERMISSION_DENIED/);
  });
});

describe('storefront routes', () => {
  it('track, peek and redeem are public (rate-limited; JWT, when present, decides ownership) and carry no admin permission', () => {
    for (const h of ['track', 'peek', 'redeem']) {
      const fn = (CheckoutRecoveryController.prototype as any)[h];
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, fn)).toBe(true);
      expect(Reflect.getMetadata(PERMISSIONS_KEY, fn)).toBeUndefined();
    }
  });
  it('every public route has a rate limit of at most 30 per minute (so it is counted in PostgreSQL, shared by all instances)', () => {
    for (const h of ['track', 'peek', 'redeem']) {
      const fn = (CheckoutRecoveryController.prototype as any)[h];
      const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', fn);
      expect(typeof limit).toBe('number');
      expect(limit).toBeLessThanOrEqual(30);
    }
  });
});
