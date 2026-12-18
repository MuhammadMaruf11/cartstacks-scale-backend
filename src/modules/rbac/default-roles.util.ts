// PHASE 11EA-V: seed helper for the default RBAC roles, extracted from prisma/seed.ts so it can be unit-tested with a
// fake database (no Postgres needed).
//
// Rule: default grants are applied ONLY when a role is first created. A role that already exists keeps exactly the
// grants it has: re-running the seed never re-grants something a Super Admin revoked and never widens an existing
// Admin/Staff/custom role. The one exception is the protected system role (Super Admin), which is the wildcard role:
// it is topped up with every catalogued permission, exactly as before.

export type DefaultRolePermissions = string[] | '*';

export interface DefaultRoleSpec {
  name: string;
  slug: string;
  description: string;
  isSystem: boolean;
  permissions: DefaultRolePermissions;
}

// The subset of PrismaClient the helper uses (PrismaClient satisfies it structurally).
export interface DefaultRoleDb {
  rbacRole: {
    findUnique(args: { where: { slug: string } }): Promise<{ id: string } | null>;
    create(args: { data: { name: string; slug: string; description: string; isSystem: boolean } }): Promise<{ id: string }>;
    update(args: { where: { slug: string }; data: { name: string; description: string; isSystem: boolean; isActive?: boolean } }): Promise<{ id: string }>;
  };
  rbacRolePermission: {
    upsert(args: {
      where: { roleId_permissionId: { roleId: string; permissionId: string } };
      update: Record<string, never>;
      create: { roleId: string; permissionId: string };
    }): Promise<unknown>;
  };
}

export async function seedDefaultRole(
  db: DefaultRoleDb,
  spec: DefaultRoleSpec,
  permissionByKey: Map<string, { id: string }>,
  catalogKeys: string[],
): Promise<{ role: { id: string }; created: boolean; granted: number }> {
  const existing = await db.rbacRole.findUnique({ where: { slug: spec.slug } });
  const meta = {
    name: spec.name,
    description: spec.description,
    isSystem: spec.isSystem,
    // A seeded Super Admin must have an active RBAC role or the permission
    // resolver filters the role out and every permission-guarded route denies it.
    ...(spec.isSystem ? { isActive: true } : {}),
  };
  const role = existing
    ? await db.rbacRole.update({ where: { slug: spec.slug }, data: meta })
    : await db.rbacRole.create({ data: { slug: spec.slug, ...meta } });

  const created = !existing;
  if (!created && !spec.isSystem) return { role, created, granted: 0 };

  const keys = spec.permissions === '*' ? catalogKeys : spec.permissions;
  let granted = 0;
  for (const key of keys) {
    const permission = permissionByKey.get(key);
    if (!permission) continue;
    await db.rbacRolePermission.upsert({
      where: { roleId_permissionId: { roleId: role.id, permissionId: permission.id } },
      update: {},
      create: { roleId: role.id, permissionId: permission.id },
    });
    granted++;
  }
  return { role, created, granted };
}
