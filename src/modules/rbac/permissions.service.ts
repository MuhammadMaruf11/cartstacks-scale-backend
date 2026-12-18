/* eslint-disable prettier/prettier */
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';

// How long a user's resolved permission-key set is cached for (section 30).
// Short enough that a role/permission change (which also actively
// invalidates this key — see invalidateForUser()/invalidateForRole() below)
// isn't the only thing standing between a stale cache and reality.
const PERMISSIONS_CACHE_TTL_SECONDS = 300;

function cacheKeyForUser(userId: string) {
  return `rbac:permissions:user:${userId}`;
}

@Injectable()
export class PermissionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  // PERFORMANCE (section 30) — this is the one lookup every
  // @RequirePermissions()-guarded request makes (see PermissionsGuard), so
  // it's cached per-user rather than re-joining
  // user → RbacUserRole → RbacRole → RbacRolePermission → RbacPermission on
  // every single request. Cache is invalidated (not just left to expire)
  // whenever something that changes the *result* of this query happens —
  // see the three invalidate* methods below and their call sites in
  // RolesService.
  async getUserPermissionKeys(userId: string): Promise<Set<string>> {
    const cached = await this.redis.get<string[]>(cacheKeyForUser(userId));
    if (cached) {
      return new Set(cached);
    }

    const userRoles = await this.prisma.rbacUserRole.findMany({
      where: {
        userId,
        role: { isActive: true },
      },
      select: {
        role: {
          select: {
            isSystem: true,
            rolePermissions: {
              where: { permission: { isActive: true } },
              select: { permission: { select: { key: true } } },
            },
          },
        },
      },
    });

    // SUPER-ADMIN SAFETY (section 20) — a user holding an isSystem role
    // (seeded exactly once, for Super Admin — see seed.ts) always has every
    // *currently active* permission, rather than whatever subset happens to
    // be attached to that role row. This is what keeps a system role from
    // being accidentally neutered by someone editing its permission list —
    // RolesService additionally refuses to edit an isSystem role's
    // permissions at all, so in practice this branch and that guard both
    // have to be bypassed for a Super Admin to end up under-permissioned.
    const hasSystemRole = userRoles.some((ur) => ur.role.isSystem);
    let keys: string[];
    if (hasSystemRole) {
      const allActive = await this.prisma.rbacPermission.findMany({
        where: { isActive: true },
        select: { key: true },
      });
      keys = allActive.map((p) => p.key);
    } else {
      const keySet = new Set<string>();
      for (const ur of userRoles) {
        for (const rp of ur.role.rolePermissions) {
          keySet.add(rp.permission.key);
        }
      }
      keys = Array.from(keySet);
    }

    await this.redis.set(
      cacheKeyForUser(userId),
      keys,
      PERMISSIONS_CACHE_TTL_SECONDS,
    );
    return new Set(keys);
  }

  // Active admin users who currently hold `key` (directly via an active role's
  // active permission, or through an active system role, which implicitly holds
  // every permission - same rule as getUserPermissionKeys). Used to address
  // admin notifications; NotificationsService.create() called this method but it
  // did not exist, so permission-addressed notifications had no recipients.
  async findUsersWithPermission(key: string): Promise<{ id: string }[]> {
    const rows = await this.prisma.rbacUserRole.findMany({
      where: {
        user: { isActive: true },
        role: {
          isActive: true,
          OR: [
            { isSystem: true },
            {
              rolePermissions: {
                some: { permission: { key, isActive: true } },
              },
            },
          ],
        },
      },
      select: { userId: true },
      distinct: ['userId'],
    });
    return rows.map((r) => ({ id: r.userId }));
  }

  async userHasPermission(userId: string, key: string): Promise<boolean> {
    const keys = await this.getUserPermissionKeys(userId);
    return keys.has(key);
  }

  async userHasAnyPermission(userId: string, keys: string[]): Promise<boolean> {
    const owned = await this.getUserPermissionKeys(userId);
    return keys.some((k) => owned.has(k));
  }

  async userHasAllPermissions(userId: string, keys: string[]): Promise<boolean> {
    const owned = await this.getUserPermissionKeys(userId);
    return keys.every((k) => owned.has(k));
  }

  async invalidateForUser(userId: string) {
    await this.redis.del(cacheKeyForUser(userId));
  }

  // Role permissions changed, or the role itself was (de)activated — every
  // user holding that role needs their cache dropped, not just the actor
  // who made the change.
  async invalidateForRole(roleId: string) {
    const affected = await this.prisma.rbacUserRole.findMany({
      where: { roleId },
      select: { userId: true },
    });
    await Promise.all(affected.map((ur) => this.invalidateForUser(ur.userId)));
  }

  // A permission itself was (de)activated — every role that grants it (and
  // therefore every user holding one of those roles) is affected. Also
  // invalidates every Super Admin (isSystem role) holder regardless of
  // whether this permission is linked to any role at all — see
  // invalidateForSystemRoleHolders() below for why that's a separate,
  // always-necessary step.
  async invalidateForPermission(permissionId: string) {
    const roles = await this.prisma.rbacRolePermission.findMany({
      where: { permissionId },
      select: { roleId: true },
    });
    await Promise.all(roles.map((rp) => this.invalidateForRole(rp.roleId)));
    await this.invalidateForSystemRoleHolders();
  }

  // PERMISSION LIFECYCLE CACHE CORRECTNESS (Product/Catalog phase, section
  // B2) — a Super Admin's (isSystem role) effective permission set is
  // "every currently active RbacPermission", computed by the isSystem
  // short-circuit branch in getUserPermissionKeys() above — it does NOT go
  // through any RbacRolePermission link at all. That means creating a
  // brand-new permission (which by definition isn't linked to any role
  // yet) or flipping an existing permission's isActive flag can change what
  // a Super Admin resolves to even when invalidateForPermission()'s
  // role-linkage walk above finds zero affected roles. Called directly
  // after both createPermission() and updatePermission()'s isActive change
  // in RolesService, so cached Super Admin permission sets are never stale
  // for the remainder of the Redis TTL after either of those actions.
  async invalidateForSystemRoleHolders() {
    const holders = await this.prisma.rbacUserRole.findMany({
      where: { role: { isSystem: true } },
      select: { userId: true },
    });
    await Promise.all(holders.map((h) => this.invalidateForUser(h.userId)));
  }
}
