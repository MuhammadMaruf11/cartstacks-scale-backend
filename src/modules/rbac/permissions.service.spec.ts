import { PermissionsService } from './permissions.service';

// Plain manual mocks rather than @nestjs/testing's TestingModule — these
// are simple constructor-injected services, so instantiating them directly
// with jest.fn() mocks for PrismaService/RedisService is enough and avoids
// needing a real Nest DI container or database for this pass.
function createMockPrisma() {
  return {
    rbacUserRole: { findMany: jest.fn(), count: jest.fn() },
    rbacPermission: { findMany: jest.fn() },
    rbacRolePermission: { findMany: jest.fn() },
  } as any;
}

function createMockRedis() {
  return {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
    del: jest.fn().mockResolvedValue(undefined),
  } as any;
}

describe('PermissionsService', () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let redis: ReturnType<typeof createMockRedis>;
  let service: PermissionsService;

  beforeEach(() => {
    prisma = createMockPrisma();
    redis = createMockRedis();
    service = new PermissionsService(prisma, redis);
  });

  // "Super Admin resolves all active permissions" (correction pass, item 5)
  it('resolves every currently active permission for a user holding an isSystem role, regardless of that role\'s own attached permissions', async () => {
    prisma.rbacUserRole.findMany.mockResolvedValue([
      {
        role: {
          isSystem: true,
          // Deliberately only one permission attached to the role row —
          // the isSystem short-circuit must ignore this and return every
          // active permission anyway (see PermissionsService's own comment
          // on why: a system role can't be accidentally neutered).
          rolePermissions: [{ permission: { key: 'orders.view' } }],
        },
      },
    ]);
    prisma.rbacPermission.findMany.mockResolvedValue([
      { key: 'orders.view' },
      { key: 'orders.force_process' },
      { key: 'roles.manage' },
    ]);

    const keys = await service.getUserPermissionKeys('super-admin-user-id');

    expect(prisma.rbacPermission.findMany).toHaveBeenCalledWith({
      where: { isActive: true },
      select: { key: true },
    });
    expect(Array.from(keys).sort()).toEqual(
      ['orders.force_process', 'orders.view', 'roles.manage'].sort(),
    );
  });

  // "Inactive RBAC role does not grant permissions" (correction pass, item
  // 5) — the query itself filters `role: { isActive: true }`, so a
  // RbacUserRole pointing at a now-inactive role simply never comes back
  // from the query at all.
  it('does not resolve any permissions from a role that has been deactivated', async () => {
    prisma.rbacUserRole.findMany.mockResolvedValue([]);

    const keys = await service.getUserPermissionKeys('staff-user-id');

    expect(prisma.rbacUserRole.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'staff-user-id', role: { isActive: true } },
      }),
    );
    expect(keys.size).toBe(0);
  });

  it('unions permissions across a non-system role\'s attached permissions only', async () => {
    prisma.rbacUserRole.findMany.mockResolvedValue([
      {
        role: {
          isSystem: false,
          rolePermissions: [
            { permission: { key: 'orders.view' } },
            { permission: { key: 'orders.process' } },
          ],
        },
      },
    ]);

    const keys = await service.getUserPermissionKeys('regular-staff-id');

    expect(prisma.rbacPermission.findMany).not.toHaveBeenCalled();
    expect(Array.from(keys).sort()).toEqual(['orders.process', 'orders.view']);
  });

  it('userHasPermission reflects the resolved set', async () => {
    prisma.rbacUserRole.findMany.mockResolvedValue([
      {
        role: {
          isSystem: false,
          rolePermissions: [{ permission: { key: 'orders.force_process' } }],
        },
      },
    ]);

    await expect(service.userHasPermission('u1', 'orders.force_process')).resolves.toBe(true);
    await expect(service.userHasPermission('u1', 'roles.manage')).resolves.toBe(false);
  });
});
