import { PrismaClient, Role } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { Redis } from 'ioredis';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSION_CATALOG } from '../src/modules/rbac/permission-catalog';
import { seedDefaultRole, type DefaultRoleDb, type DefaultRolePermissions } from '../src/modules/rbac/default-roles.util';

const prisma = new PrismaClient();
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');

// Redis safety: the seed must never wipe Redis (no flushall/flushdb): that would delete BullMQ queues/jobs, locks,
// idempotency keys and every other cache. The only cached RBAC data is each user's resolved permission set, stored by
// PermissionsService under exactly `rbac:permissions:user:<userId>` (TTL 300 s). After the seed changed role grants, only
// those exact keys, for users that hold an RBAC role, are deleted. No pattern / SCAN / KEYS is used. Best effort: if
// Redis is unreachable nothing is lost (the entries expire on their own within 5 minutes).
const rbacPermissionCacheKey = (userId: string) => `rbac:permissions:user:${userId}`;

async function invalidateRbacPermissionCache() {
  try {
    const holders = await prisma.rbacUserRole.findMany({ select: { userId: true }, distinct: ['userId'] });
    const keys = holders.map((h) => rbacPermissionCacheKey(h.userId));
    for (let i = 0; i < keys.length; i += 500) {
      await redis.del(...keys.slice(i, i + 500));
    }
    console.log(`✅ Invalidated ${keys.length} RBAC permission cache entr${keys.length === 1 ? 'y' : 'ies'} (targeted keys only)`);
  } catch (err) {
    console.warn('⚠️ Redis unavailable: RBAC permission cache not invalidated (entries expire within 5 minutes):', err);
  }
}

async function main() {
  // PRODUCTION SAFETY: this seed sets up required admin/RBAC data. It never flushes Redis (see invalidateRbacPermissionCache).
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.ALLOW_PRODUCTION_SEED !== 'true'
  ) {
    console.error(
      '❌ Refusing to run the seed with NODE_ENV=production. It is not safe for a production database. ' +
        'Set ALLOW_PRODUCTION_SEED=true only if you really intend this (and have a verified backup).',
    );
    process.exit(1);
  }

  // A clean database must never receive a publicly known default password. Existing seeded
  // administrators remain untouched on reruns; first-time provisioning requires an operator
  // supplied secret through the process environment and never logs it.
  const existingAdmin = await prisma.user.findUnique({
    where: { email: 'admin@example.com' },
    select: { id: true },
  });
  const initialAdminPassword = process.env.INITIAL_SUPER_ADMIN_PASSWORD;
  if (!existingAdmin && (!initialAdminPassword || initialAdminPassword.length < 12)) {
    throw new Error('Set INITIAL_SUPER_ADMIN_PASSWORD to a value of at least 12 characters before first-time admin provisioning.');
  }

  // ---------------------------------------------------------------------
  // Admin (mandatory)
  // ---------------------------------------------------------------------

  // 1. Super admin role upsert
  const superAdminRole = await prisma.rbacRole.upsert({
    where: { slug: 'super-admin' },
    update: { isSystem: true, isActive: true },
    create: {
      name: 'MD. BIKROM HOSSAIN',
      slug: 'super-admin',
      isSystem: true,
      description: 'System-wide Super Administrator role',
    },
  });

  // Bind all permission catalog items to the super admin role
  for (const p of PERMISSION_CATALOG) {
    const rec = await prisma.rbacPermission.upsert({
      where: { key: p.key },
      update: {
        module: p.module,
        resource: p.resource,
        action: p.action,
        description: p.description,
      },
      create: p,
    });

    await prisma.rbacRolePermission.upsert({
      where: {
        roleId_permissionId: {
          roleId: superAdminRole.id,
          permissionId: rec.id,
        },
      },
      update: {},
      create: {
        roleId: superAdminRole.id,
        permissionId: rec.id,
      },
    });
  }

  // 2. Hash admin password
  const passwordHash = existingAdmin ? undefined : await bcrypt.hash(initialAdminPassword!, 12);

  // 3. Upsert admin user
  const adminUser = await prisma.user.upsert({
    where: { email: 'admin@example.com' },
    update: {
      role: Role.SUPER_ADMIN,
      isActive: true,
    },
    create: {
      name: 'MD. BIKROM HOSSAIN',
      email: 'admin@example.com',
      passwordHash: passwordHash!,
      role: Role.SUPER_ADMIN,
      isActive: true,
    },
  });

  // 4. Link admin user to super admin RBAC role
  await prisma.rbacUserRole.upsert({
    where: {
      userId_roleId: {
        userId: adminUser.id,
        roleId: superAdminRole.id,
      },
    },
    update: {},
    create: {
      userId: adminUser.id,
      roleId: superAdminRole.id,
    },
  });

  console.log('✅ Super Admin account reactivated!');
  console.log('✅ Initial admin credentials were provisioned without logging the password.');

  // ---------------------------------------------------------------------
  // RBAC FOUNDATION PHASE — permissions, default roles, legacy role migration
  // ---------------------------------------------------------------------
  console.log('Seeding RBAC permissions and default roles...');

  const permissionByKey = new Map<string, { id: string }>();
  for (const p of PERMISSION_CATALOG) {
    const rec = await prisma.rbacPermission.upsert({
      where: { key: p.key },
      update: {
        module: p.module,
        resource: p.resource,
        action: p.action,
        description: p.description,
      },
      create: p,
    });
    permissionByKey.set(p.key, rec);
  }
  console.log(`✅ RBAC permissions: ${permissionByKey.size}`);

  // 11EA-V: grants are applied only when a role is first created (see seedDefaultRole), so re-running the seed never
  // re-grants what a Super Admin revoked and never widens an existing Admin/Staff/custom role.
  const catalogKeys = PERMISSION_CATALOG.map((p) => p.key);
  async function upsertDefaultRole(
    name: string,
    slug: string,
    description: string,
    isSystem: boolean,
    permissions: DefaultRolePermissions,
  ) {
    const { role } = await seedDefaultRole(
      // Structural subset of PrismaClient; cast because Prisma's generic method types are wider than DefaultRoleDb.
      prisma as unknown as DefaultRoleDb,
      { name, slug, description, isSystem, permissions },
      permissionByKey,
      catalogKeys,
    );
    return role;
  }

  const superAdminRbacRole = await upsertDefaultRole(
    'Super Admin',
    'super-admin',
    'Full, unrestricted system access. Protected system role — cannot be edited, deactivated, or deleted.',
    true,
    '*',
  );
  const adminRbacRole = await upsertDefaultRole(
    'Admin',
    'admin',
    'Broad administrative access to all business modules except role/permission management and the sensitive order-reopen action.',
    false,
    // 11EA: single source of truth is DEFAULT_ROLE_PERMISSIONS (spec-tested). It was previously duplicated here and had
    // drifted (Staff was seeded with orders.update, which the catalog and its specs say Staff must not have).
    DEFAULT_ROLE_PERMISSIONS['admin'],
  );
  const staffRbacRole = await upsertDefaultRole(
    'Staff',
    'staff',
    'Day-to-day operational access — view and progress orders, no destructive, financial, or sensitive actions.',
    false,
    DEFAULT_ROLE_PERMISSIONS['staff'],
  );
  console.log('✅ RBAC default roles: Super Admin, Admin, Staff');

  // EXISTING ROLE MIGRATION
  const legacyRoleMap: Record<string, { id: string }> = {
    [Role.SUPER_ADMIN]: superAdminRbacRole,
    [Role.ADMIN]: adminRbacRole,
    [Role.STAFF]: staffRbacRole,
  };
  const existingStaffUsers = await prisma.user.findMany({
    where: { role: { in: [Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF] } },
    select: { id: true, role: true },
  });
  let migratedUserRoleCount = 0;
  for (const u of existingStaffUsers) {
    const targetRole = legacyRoleMap[u.role];
    if (!targetRole) continue;
    const alreadyAssigned = await prisma.rbacUserRole.findFirst({
      where: { userId: u.id },
    });
    if (alreadyAssigned) continue;
    await prisma.rbacUserRole.create({
      data: { userId: u.id, roleId: targetRole.id },
    });
    migratedUserRoleCount++;
  }
  console.log(
    `✅ Migrated ${migratedUserRoleCount} existing admin/staff user(s) from the legacy Role enum to RBAC roles`,
  );

  await invalidateRbacPermissionCache();
}

main()
  .catch((e) => {
    console.error('❌ Error during seeding:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await redis.quit();
  });
