/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return */
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { InventoryController } from './inventory.controller';

const reads = [
  ['findAll', 'inventory.view'],
  ['findLowStockCount', 'inventory.view'],
  ['findAllLedgerEntries', 'inventory.view'],
  ['findOne', 'inventory.view'],
  ['findLedger', 'inventory.view'],
] as const;

const mutations = [
  ['create', 'inventory.update'],
  ['update', 'inventory.update'],
  ['adjustStock', 'inventory.adjust'],
  ['remove', 'inventory.update'],
] as const;

const roles = [Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF] as const;
const allInventoryPermissions = [
  'inventory.view',
  'inventory.update',
  'inventory.adjust',
];

function authorizationHarness(grants: Record<string, string[]>) {
  const reflector = new Reflector();
  const permissionService = {
    userHasAnyPermission: jest.fn((userId: string, keys: string[]) =>
      Promise.resolve(keys.some((key) => (grants[userId] ?? []).includes(key))),
    ),
  };
  const roleGuard = new RolesGuard(reflector);
  const permissionGuard = new PermissionsGuard(
    reflector,
    permissionService as any,
  );
  const service = {
    create: jest.fn().mockResolvedValue('called'),
    findAll: jest.fn().mockResolvedValue('called'),
    findLowStockCount: jest.fn().mockResolvedValue('called'),
    findAllLedgerEntries: jest.fn().mockResolvedValue('called'),
    findOne: jest.fn().mockResolvedValue('called'),
    findLedger: jest.fn().mockResolvedValue('called'),
    update: jest.fn().mockResolvedValue('called'),
    adjustStock: jest.fn().mockResolvedValue('called'),
    remove: jest.fn().mockResolvedValue('called'),
  };
  const controller = new InventoryController(service as any);

  function context(handler: string, user: { id: string; role: Role }) {
    return {
      getHandler: () => (InventoryController.prototype as any)[handler],
      getClass: () => InventoryController,
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    } as any;
  }

  async function dispatch(handler: string, user: { id: string; role: Role }) {
    const ctx = context(handler, user);
    if (!roleGuard.canActivate(ctx)) return false;
    await permissionGuard.canActivate(ctx);
    return (controller as any)[handler]('inventory-id', {});
  }

  return { dispatch, permissionService, service };
}

describe('Inventory controller authorization', () => {
  it.each(reads)(
    '%s keeps all three roles read-only capable with inventory.view',
    async (handler) => {
      const grants = {
        super_admin: allInventoryPermissions,
        admin: allInventoryPermissions,
        staff: ['inventory.view'],
      };
      const auth = authorizationHarness(grants);

      for (const role of roles) {
        await expect(
          auth.dispatch(handler, { id: role.toLowerCase(), role }),
        ).resolves.toBe('called');
      }
    },
  );

  it.each(mutations)(
    '%s allows Admin and Super Admin with its existing permission',
    async (handler, permission) => {
      const auth = authorizationHarness({
        super_admin: allInventoryPermissions,
        admin: allInventoryPermissions,
      });

      await expect(
        auth.dispatch(handler, { id: 'super_admin', role: Role.SUPER_ADMIN }),
      ).resolves.toBe('called');
      await expect(
        auth.dispatch(handler, { id: 'admin', role: Role.ADMIN }),
      ).resolves.toBe('called');
      expect(permission).toMatch(/^inventory\.(update|adjust)$/);
    },
  );

  it.each(mutations)(
    '%s denies Staff even with a stale extra mutation grant',
    async (handler) => {
      const auth = authorizationHarness({
        staff: allInventoryPermissions,
      });

      await expect(
        auth.dispatch(handler, { id: 'staff', role: Role.STAFF }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(
        auth.service[handler as keyof typeof auth.service],
      ).not.toHaveBeenCalled();
    },
  );

  it('has the intended role and permission metadata on every endpoint', () => {
    const reflector = new Reflector();
    for (const [handler, permission] of [...reads, ...mutations]) {
      expect(
        reflector.get(
          'requiredPermissions',
          (InventoryController.prototype as any)[handler],
        ),
      ).toEqual([permission]);
    }

    for (const [handler] of mutations) {
      expect(
        reflector.get('roles', (InventoryController.prototype as any)[handler]),
      ).toEqual([Role.SUPER_ADMIN, Role.ADMIN]);
    }
  });
});
