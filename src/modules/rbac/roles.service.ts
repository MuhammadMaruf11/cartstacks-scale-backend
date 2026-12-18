import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { Role } from '@prisma/client';
import { PermissionsService } from './permissions.service';
import { AuditLogService } from './audit-log.service';
import { CreateRoleDto } from './dto/create-role.dto';
import { UpdateRoleDto } from './dto/update-role.dto';
import { CreatePermissionDto } from './dto/create-permission.dto';
import { UpdatePermissionDto } from './dto/update-permission.dto';

function slugify(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

const ROLE_LIST_SELECT = {
  id: true,
  name: true,
  slug: true,
  description: true,
  isActive: true,
  isSystem: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { userRoles: true, rolePermissions: true } },
} as const;

@Injectable()
export class RolesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly auditLog: AuditLogService,
  ) {}

  // ------------------------------------------------------------------
  // Roles
  // ------------------------------------------------------------------

  async findAllRoles() {
    const roles = await this.prisma.rbacRole.findMany({
      select: ROLE_LIST_SELECT,
      orderBy: { createdAt: 'asc' },
    });
    return roles.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      description: r.description,
      isActive: r.isActive,
      isSystem: r.isSystem,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      userCount: r._count.userRoles,
      permissionCount: r._count.rolePermissions,
    }));
  }

  async findOneRole(id: string) {
    const role = await this.prisma.rbacRole.findUnique({
      where: { id },
      include: {
        rolePermissions: { include: { permission: true } },
      },
    });
    if (!role) throw new NotFoundException('Role not found');
    return {
      id: role.id,
      name: role.name,
      slug: role.slug,
      description: role.description,
      isActive: role.isActive,
      isSystem: role.isSystem,
      createdAt: role.createdAt,
      updatedAt: role.updatedAt,
      permissions: role.rolePermissions.map((rp) => rp.permission),
    };
  }

  async createRole(dto: CreateRoleDto, actorId: string | null) {
    const slug = slugify(dto.name);
    const existing = await this.prisma.rbacRole.findFirst({
      where: { OR: [{ name: dto.name }, { slug }] },
    });
    if (existing) {
      throw new ConflictException('A role with this name already exists');
    }

    const role = await this.prisma.rbacRole.create({
      data: {
        name: dto.name,
        slug,
        description: dto.description,
        isActive: dto.isActive ?? true,
        rolePermissions: dto.permissionIds?.length
          ? { create: dto.permissionIds.map((permissionId) => ({ permissionId })) }
          : undefined,
      },
    });

    await this.auditLog.record({
      actorId,
      action: 'role.created',
      module: 'rbac',
      entityId: role.id,
      after: { name: role.name, permissionIds: dto.permissionIds ?? [] },
    });

    return this.findOneRole(role.id);
  }

  async updateRole(id: string, dto: UpdateRoleDto, actorId: string | null) {
    const role = await this.prisma.rbacRole.findUnique({ where: { id } });
    if (!role) throw new NotFoundException('Role not found');

    // SUPER-ADMIN SAFETY (section 20) — a system role's active state and
    // permission set can't be edited through the normal role-management
    // endpoints at all, so it can never be accidentally neutered by
    // day-to-day role editing. Renaming/redescribing is still allowed
    // (cosmetic only).
    if (role.isSystem) {
      if (dto.isActive === false) {
        throw new ForbiddenException(
          'This is a protected system role and cannot be deactivated.',
        );
      }
      if (dto.permissionIds !== undefined) {
        throw new ForbiddenException(
          'This is a protected system role — its permissions cannot be changed. It always has every active permission.',
        );
      }
    }

    const before = await this.findOneRole(id);

    let newSlug: string | undefined;
    if (dto.name && dto.name !== role.name) {
      newSlug = slugify(dto.name);
      const clash = await this.prisma.rbacRole.findFirst({
        where: { id: { not: id }, OR: [{ name: dto.name }, { slug: newSlug }] },
      });
      if (clash) throw new ConflictException('A role with this name already exists');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.rbacRole.update({
        where: { id },
        data: {
          name: dto.name,
          slug: newSlug,
          description: dto.description,
          isActive: dto.isActive,
        },
      });

      if (dto.permissionIds !== undefined) {
        await tx.rbacRolePermission.deleteMany({ where: { roleId: id } });
        if (dto.permissionIds.length > 0) {
          await tx.rbacRolePermission.createMany({
            data: dto.permissionIds.map((permissionId) => ({
              roleId: id,
              permissionId,
            })),
          });
        }
      }
    });

    await this.permissions.invalidateForRole(id);

    const after = await this.findOneRole(id);
    await this.auditLog.record({
      actorId,
      action: 'role.updated',
      module: 'rbac',
      entityId: id,
      before,
      after,
    });

    return after;
  }

  async removeRole(id: string, actorId: string | null) {
    const role = await this.prisma.rbacRole.findUnique({
      where: { id },
      include: { _count: { select: { userRoles: true } } },
    });
    if (!role) throw new NotFoundException('Role not found');

    if (role.isSystem) {
      throw new ForbiddenException('This is a protected system role and cannot be deleted.');
    }

    // DO NOT SILENTLY ORPHAN USERS (section 9) — reassignment must happen
    // first; this never leaves a user with no role as a side effect of
    // deleting the role they were on.
    if (role._count.userRoles > 0) {
      throw new ConflictException(
        `Cannot delete "${role.name}" — ${role._count.userRoles} user(s) are still assigned to it. Reassign them to a different role first.`,
      );
    }

    await this.prisma.rbacRole.delete({ where: { id } });
    await this.auditLog.record({
      actorId,
      action: 'role.deleted',
      module: 'rbac',
      entityId: id,
      before: { name: role.name },
    });
    return { success: true };
  }

  // ------------------------------------------------------------------
  // Permissions
  // ------------------------------------------------------------------

  async findAllPermissions() {
    return this.prisma.rbacPermission.findMany({
      orderBy: [{ module: 'asc' }, { action: 'asc' }],
    });
  }

  async createPermission(dto: CreatePermissionDto, actorId: string | null) {
    const existing = await this.prisma.rbacPermission.findUnique({
      where: { key: dto.key },
    });
    if (existing) {
      throw new ConflictException('A permission with this key already exists');
    }
    const permission = await this.prisma.rbacPermission.create({ data: dto });
    // PERMISSION LIFECYCLE CACHE CORRECTNESS (section B2) — a brand-new
    // permission isn't linked to any role yet, so it can only ever affect
    // Super Admin (isSystem) holders' "all active permissions" resolution
    // — see PermissionsService.invalidateForSystemRoleHolders()'s own
    // comment for the full reasoning.
    await this.permissions.invalidateForSystemRoleHolders();
    await this.auditLog.record({
      actorId,
      action: 'permission.created',
      module: 'rbac',
      entityId: permission.id,
      after: permission,
    });
    return permission;
  }

  // PERMISSION LIFECYCLE (section B1) — update (including
  // activate/deactivate via isActive). Hard deletion is deliberately not
  // exposed: removing a permission row out from under an existing
  // RbacRolePermission link would silently and invisibly shrink a role's
  // grants (or, worse, leave a dangling FK if the cascade behavior ever
  // changed). Deactivating is the safe, reversible equivalent — an
  // inactive permission is already excluded everywhere it matters
  // (PermissionsService only ever resolves `isActive: true` permissions,
  // both for normal roles' rolePermissions.where and for the Super Admin
  // short-circuit's own findMany).
  async updatePermission(
    id: string,
    dto: UpdatePermissionDto,
    actorId: string | null,
  ) {
    const before = await this.prisma.rbacPermission.findUnique({ where: { id } });
    if (!before) throw new NotFoundException('Permission not found');

    const after = await this.prisma.rbacPermission.update({
      where: { id },
      data: dto,
    });

    // Only the isActive flag actually changes what any cached permission
    // set resolves to (module/resource/action/description are display-only
    // metadata) — but invalidating unconditionally on any update is cheap
    // and simpler/safer than trying to diff which specific fields changed.
    await this.permissions.invalidateForPermission(id);

    await this.auditLog.record({
      actorId,
      action: 'permission.updated',
      module: 'rbac',
      entityId: id,
      before,
      after,
    });
    return after;
  }

  // ------------------------------------------------------------------
  // User ↔ Role assignment
  // ------------------------------------------------------------------

  // Single-role-at-a-time from the admin UI's point of view (replaces
  // whatever role(s) the user currently holds) — the schema itself
  // supports multiple simultaneous roles (see RbacUserRole in
  // schema.prisma) for if/when the UI needs that later.
  async setUserRole(userId: string, roleId: string, actorId: string | null) {
    const [user, role] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        include: { rbacUserRoles: { include: { role: true } } },
      }),
      this.prisma.rbacRole.findUnique({ where: { id: roleId } }),
    ]);
    if (!user) throw new NotFoundException('User not found');
    if (!role) throw new NotFoundException('Role not found');
    if (!role.isActive) {
      throw new BadRequestException('Cannot assign an inactive role');
    }

    // CUSTOMER ACCOUNTS MUST NEVER RECEIVE ADMIN/STAFF RBAC ROLES
    // (correction pass, item 3) — RBAC is for admin/staff authorization
    // only (see permission-catalog.ts and the seed migration's deliberate
    // omission of a CUSTOMER mapping). The legacy `role` enum column is
    // still the one authoritative signal for "is this even an admin/staff
    // account at all" (see the note on User.role in schema.prisma), so it's
    // what this check is against — not a new/second role concept.
    if (user.role === Role.CUSTOMER) {
      throw new BadRequestException(
        'Cannot assign an RBAC role to a customer account. RBAC roles are for admin/staff accounts only.',
      );
    }

    // SUPER-ADMIN SAFETY (section 20) — refuse to take a user OFF an
    // isSystem role if they are the only remaining holder of it, so the
    // highest-privileged account can never be locked out via normal role
    // reassignment. (Assigning someone ONTO the system role, or adding a
    // second Super Admin, is always fine.)
    const currentSystemRole = user.rbacUserRoles.find((ur) => ur.role.isSystem);
    if (currentSystemRole && currentSystemRole.roleId !== roleId) {
      const holderCount = await this.prisma.rbacUserRole.count({
        where: { roleId: currentSystemRole.roleId },
      });
      if (holderCount <= 1) {
        throw new ForbiddenException(
          'This user is the last holder of a protected system role and cannot be reassigned. Assign the system role to another user first.',
        );
      }
    }

    const before = user.rbacUserRoles.map((ur) => ur.role.name);

    await this.prisma.$transaction([
      this.prisma.rbacUserRole.deleteMany({ where: { userId } }),
      this.prisma.rbacUserRole.create({ data: { userId, roleId } }),
    ]);
    await this.permissions.invalidateForUser(userId);

    await this.auditLog.record({
      actorId,
      action: 'user.role_changed',
      module: 'rbac',
      entityId: userId,
      before: { roles: before },
      after: { roles: [role.name] },
    });

    return { success: true };
  }

  async getUserRole(userId: string) {
    const userRoles = await this.prisma.rbacUserRole.findMany({
      where: { userId },
      include: { role: true },
    });
    return userRoles.map((ur) => ur.role);
  }

  async getMyPermissions(userId: string) {
    const [roles, permissionKeys] = await Promise.all([
      this.getUserRole(userId),
      this.permissions.getUserPermissionKeys(userId),
    ]);
    return {
      roles: roles.map((r) => ({ id: r.id, name: r.name, slug: r.slug, isSystem: r.isSystem })),
      permissions: Array.from(permissionKeys),
    };
  }
}
