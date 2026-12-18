import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { RolesService } from './roles.service';

function createMockPrisma() {
  return {
    user: { findUnique: jest.fn() },
    rbacRole: { findUnique: jest.fn() },
    rbacUserRole: {
      count: jest.fn(),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({}),
    },
    $transaction: jest.fn().mockResolvedValue(undefined),
  } as any;
}

function createMockPermissions() {
  return { invalidateForUser: jest.fn(), invalidateForRole: jest.fn() } as any;
}

function createMockAuditLog() {
  return { record: jest.fn() } as any;
}

describe('RolesService.setUserRole', () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let permissions: ReturnType<typeof createMockPermissions>;
  let auditLog: ReturnType<typeof createMockAuditLog>;
  let service: RolesService;

  beforeEach(() => {
    prisma = createMockPrisma();
    permissions = createMockPermissions();
    auditLog = createMockAuditLog();
    service = new RolesService(prisma, permissions, auditLog);
  });

  // "last protected Super Admin cannot be removed/reassigned" (correction
  // pass, item 5 — exercising the existing section-20 safety rule)
  it('refuses to reassign the last remaining holder of a system (isSystem) role away from it', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'super-admin-user',
      role: Role.SUPER_ADMIN,
      rbacUserRoles: [
        { roleId: 'system-role-id', role: { id: 'system-role-id', isSystem: true, name: 'Super Admin' } },
      ],
    });
    prisma.rbacRole.findUnique.mockResolvedValue({
      id: 'admin-role-id',
      isActive: true,
      name: 'Admin',
    });
    prisma.rbacUserRole.count.mockResolvedValue(1); // the only holder

    await expect(
      service.setUserRole('super-admin-user', 'admin-role-id', 'some-actor'),
    ).rejects.toThrow(ForbiddenException);

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(permissions.invalidateForUser).not.toHaveBeenCalled();
  });

  it('allows reassigning a system-role user when at least one other holder remains', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'super-admin-user-2',
      role: Role.SUPER_ADMIN,
      rbacUserRoles: [
        { roleId: 'system-role-id', role: { id: 'system-role-id', isSystem: true, name: 'Super Admin' } },
      ],
    });
    prisma.rbacRole.findUnique.mockResolvedValue({
      id: 'admin-role-id',
      isActive: true,
      name: 'Admin',
    });
    prisma.rbacUserRole.count.mockResolvedValue(2); // another holder still exists

    await expect(
      service.setUserRole('super-admin-user-2', 'admin-role-id', 'some-actor'),
    ).resolves.toEqual({ success: true });

    expect(prisma.$transaction).toHaveBeenCalled();
  });

  // "customer cannot receive an admin/staff RBAC role" (correction pass,
  // item 3 & 5)
  it('rejects assigning an RBAC role to a CUSTOMER account', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'customer-user',
      role: Role.CUSTOMER,
      rbacUserRoles: [],
    });
    prisma.rbacRole.findUnique.mockResolvedValue({
      id: 'staff-role-id',
      isActive: true,
      name: 'Staff',
    });

    await expect(
      service.setUserRole('customer-user', 'staff-role-id', 'some-actor'),
    ).rejects.toThrow(BadRequestException);

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(permissions.invalidateForUser).not.toHaveBeenCalled();
  });

  it('allows assigning a role to an ordinary STAFF account', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'staff-user',
      role: Role.STAFF,
      rbacUserRoles: [],
    });
    prisma.rbacRole.findUnique.mockResolvedValue({
      id: 'staff-role-id',
      isActive: true,
      name: 'Staff',
    });

    await expect(
      service.setUserRole('staff-user', 'staff-role-id', 'some-actor'),
    ).resolves.toEqual({ success: true });

    expect(prisma.$transaction).toHaveBeenCalled();
    expect(auditLog.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'user.role_changed' }),
    );
  });
});
