import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { RolesGuard } from '../../common/guards/roles.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { PermissionsService } from '../rbac/permissions.service';
import { DbBackupController } from './db-backup.controller';
import { DbRestoreRehearsalController } from '../db-restore-rehearsal/db-restore.controller';

const backupReads = [
  [DbBackupController, 'health'],
  [DbBackupController, 'list'],
  [DbRestoreRehearsalController, 'health'],
  [DbRestoreRehearsalController, 'list'],
  [DbRestoreRehearsalController, 'get'],
] as const;

function authorizationContext(controller: any, method: string, user: any) {
  return {
    getHandler: () => controller.prototype[method],
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as any;
}

function createAuthorization(userPermissions: Record<string, string[]>) {
  const prisma = {
    rbacUserRole: {
      findMany: jest.fn(async ({ where }: any) => {
        const userId = where.userId as string;
        if (userId === 'super-admin') return [{ role: { isSystem: true, rolePermissions: [] } }];
        return [{
          role: {
            isSystem: false,
            rolePermissions: (userPermissions[userId] ?? []).map((key) => ({ permission: { key } })),
          },
        }];
      }),
    },
    rbacPermission: {
      findMany: jest.fn().mockResolvedValue([
        { key: 'system.db_backup' },
        { key: 'system.db_restore_rehearsal' },
      ]),
    },
  } as any;
  const redis = { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue(undefined) } as any;
  const reflector = new Reflector();
  return {
    roleGuard: new RolesGuard(reflector),
    permissionGuard: new PermissionsGuard(reflector, new PermissionsService(prisma, redis)),
  };
}

describe('database backup and restore read authorization', () => {
  it('allows the seeded Super Admin system role on readiness, history, backup listing, and run history', async () => {
    const guards = createAuthorization({});
    const user = { id: 'super-admin', role: Role.SUPER_ADMIN };

    for (const [controller, method] of backupReads) {
      const context = authorizationContext(controller, method, user);
      expect(guards.roleGuard.canActivate(context)).toBe(true);
      await expect(guards.permissionGuard.canActivate(context)).resolves.toBe(true);
    }
  });

  it('allows Admin only for explicitly assigned sensitive permissions', async () => {
    const guards = createAuthorization({ admin: ['system.db_backup'] });
    const backupContext = authorizationContext(DbBackupController, 'health', { id: 'admin', role: Role.ADMIN });
    const restoreContext = authorizationContext(DbRestoreRehearsalController, 'health', { id: 'admin', role: Role.ADMIN });

    expect(guards.roleGuard.canActivate(backupContext)).toBe(true);
    await expect(guards.permissionGuard.canActivate(backupContext)).resolves.toBe(true);
    expect(guards.roleGuard.canActivate(restoreContext)).toBe(true);
    await expect(guards.permissionGuard.canActivate(restoreContext)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('keeps restore access unavailable to Admin until its dedicated permission is assigned', async () => {
    const guards = createAuthorization({ admin: ['system.db_backup', 'system.db_restore_rehearsal'] });
    const context = authorizationContext(DbRestoreRehearsalController, 'health', { id: 'admin', role: Role.ADMIN });
    expect(guards.roleGuard.canActivate(context)).toBe(true);
    await expect(guards.permissionGuard.canActivate(context)).resolves.toBe(true);
  });

  it('denies missing permissions, missing identities, and non-admin account roles', async () => {
    const guards = createAuthorization({ staff: ['system.db_backup', 'system.db_restore_rehearsal'] });
    const missingGrant = authorizationContext(DbBackupController, 'health', { id: 'admin-without-grant', role: Role.ADMIN });
    const missingIdentity = authorizationContext(DbBackupController, 'health', undefined);
    const staff = authorizationContext(DbBackupController, 'health', { id: 'staff', role: Role.STAFF });

    expect(guards.roleGuard.canActivate(missingGrant)).toBe(true);
    await expect(guards.permissionGuard.canActivate(missingGrant)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guards.permissionGuard.canActivate(missingIdentity)).rejects.toBeInstanceOf(ForbiddenException);
    expect(() => guards.roleGuard.canActivate(staff)).toThrow(ForbiddenException);
  });
});
