import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSION_CATALOG } from '../rbac/permission-catalog';
import { AbandonedCartController, CartRecoveryController } from './abandoned-cart.controller';

// RBAC for abandoned-cart recovery. The REAL decorators on the REAL controllers go through the REAL PermissionsGuard.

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

const VIEW = 'abandoned_carts.view';
const MANAGE = 'abandoned_carts.manage';
const SEND = 'abandoned_carts.send_recovery';

describe('abandoned-cart permission keys', () => {
  const keys = PERMISSION_CATALOG.map((p) => p.key);
  it('exist in the catalog (so the Roles screen lists them for the Super Admin to grant/revoke)', () => {
    for (const k of [VIEW, MANAGE, SEND]) expect(keys).toContain(k);
  });
  it('Staff does NOT get them by default; Super Admin keeps everything', () => {
    const staff = DEFAULT_ROLE_PERMISSIONS['staff'] as string[];
    for (const k of [VIEW, MANAGE, SEND]) expect(staff).not.toContain(k);
    expect(DEFAULT_ROLE_PERMISSIONS['super-admin']).toBe('*');
  });
  it('the migration grants them to super-admin and admin only, never to staff', () => {
    const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261231030000_abandoned_cart_permissions/migration.sql'), 'utf8');
    for (const k of [VIEW, MANAGE, SEND]) expect(sql).toContain(`'${k}'`);
    expect(sql).toMatch(/r\."slug" IN \('super-admin', 'admin'\)/);
    expect(sql).not.toMatch(/'staff'/);
  });
});

describe('every admin route declares a permission, server-side', () => {
  const expected: Array<[string, string[]]> = [
    ['stats', [VIEW]], ['getSettings', [VIEW]], ['putSettings', [MANAGE]], ['list', [VIEW]], ['detail', [VIEW]],
    ['send', [SEND]], ['retry', [MANAGE]], ['disable', [MANAGE]],
  ];
  it.each(expected)('%s requires %j', (handler, perms) => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, AbandonedCartController.prototype[handler as keyof AbandonedCartController])).toEqual(perms);
    expect(Reflect.getMetadata(ROLES_KEY, AbandonedCartController.prototype[handler as keyof AbandonedCartController])).toBeDefined();
  });
  it('no admin handler is left without a permission', () => {
    const handlers = Object.getOwnPropertyNames(AbandonedCartController.prototype).filter((n) => n !== 'constructor');
    for (const h of handlers) expect(Reflect.getMetadata(PERMISSIONS_KEY, (AbandonedCartController.prototype as any)[h])).toBeDefined();
  });
});

describe('PermissionsGuard on the real routes (direct API requests)', () => {
  it('a role with no abandoned-cart permission is refused on every route', async () => {
    for (const h of ['stats', 'getSettings', 'putSettings', 'list', 'detail', 'send', 'retry', 'disable']) {
      await expect(runGuard(AbandonedCartController, h, ['orders.view', 'orders.update'])).rejects.toBeInstanceOf(ForbiddenException);
    }
  });
  it('view alone cannot send, retry, disable or change settings', async () => {
    for (const h of ['putSettings', 'send', 'retry', 'disable']) {
      await expect(runGuard(AbandonedCartController, h, [VIEW])).rejects.toBeInstanceOf(ForbiddenException);
    }
    for (const h of ['stats', 'list', 'detail', 'getSettings']) await expect(runGuard(AbandonedCartController, h, [VIEW])).resolves.toBe(true);
  });
  it('send_recovery is separate from manage (and from view)', async () => {
    await expect(runGuard(AbandonedCartController, 'send', [MANAGE, VIEW])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(AbandonedCartController, 'send', [SEND])).resolves.toBe(true);
    await expect(runGuard(AbandonedCartController, 'retry', [SEND, VIEW])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(AbandonedCartController, 'retry', [MANAGE])).resolves.toBe(true);
  });
  it('the refusal is an ordinary PERMISSION_DENIED 403 (does not log the user out)', async () => {
    const err: any = await runGuard(AbandonedCartController, 'send', []).catch((e) => e);
    expect(String(err.message)).toMatch(/PERMISSION_DENIED/);
    expect(String(err.message)).not.toMatch(/ROLE_NOT_ALLOWED/);
  });
});

describe('storefront routes', () => {
  it('peek is public; redeem and sync are customer-only (no admin permission, JWT identity decides ownership)', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, CartRecoveryController.prototype.peek)).toBe(true);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, CartRecoveryController.prototype.redeem)).toBeUndefined();
    expect(Reflect.getMetadata(ROLES_KEY, CartRecoveryController.prototype.redeem)).toEqual(['CUSTOMER']);
    expect(Reflect.getMetadata(ROLES_KEY, CartRecoveryController.prototype.sync)).toEqual(['CUSTOMER']);
  });
});
