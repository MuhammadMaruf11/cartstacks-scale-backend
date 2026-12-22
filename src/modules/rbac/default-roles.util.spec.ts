import { DEFAULT_ROLE_PERMISSIONS, PERMISSION_CATALOG } from './permission-catalog';
import { DefaultRoleDb, seedDefaultRole } from './default-roles.util';

// PHASE 11EA-V — the seed must apply default grants only when a role is first created, so a re-run never widens or
// undoes a Super Admin's changes. In-memory fake of the four Prisma calls the helper makes (no database).
const CATALOG_KEYS = PERMISSION_CATALOG.map((p) => p.key);
const PERMS = new Map(CATALOG_KEYS.map((k) => [k, { id: `perm:${k}` }]));

function fakeDb() {
  const roles = new Map<string, { id: string; name: string; slug: string; description: string; isSystem: boolean; isActive?: boolean }>();
  const grants = new Set<string>(); // `${roleId}|${permissionId}`
  const db: DefaultRoleDb = {
    rbacRole: {
      findUnique: async ({ where }) => roles.get(where.slug) ?? null,
      create: async ({ data }) => {
        const r = { id: `role:${data.slug}`, ...data };
        roles.set(data.slug, r);
        return r;
      },
      update: async ({ where, data }) => {
        const r = { ...roles.get(where.slug)!, ...data };
        roles.set(where.slug, r);
        return r;
      },
    },
    rbacRolePermission: {
      upsert: async ({ create }) => {
        grants.add(`${create.roleId}|${create.permissionId}`);
        return create;
      },
    },
  };
  const keysOf = (slug: string) =>
    [...grants].filter((g) => g.startsWith(`role:${slug}|`)).map((g) => g.split('|')[1].replace('perm:', '')).sort();
  return { db, roles, grants, keysOf };
}

const spec = (slug: 'admin' | 'staff') => ({
  name: slug,
  slug,
  description: `${slug} role`,
  isSystem: false,
  permissions: DEFAULT_ROLE_PERMISSIONS[slug] as string[],
});
const CRUD = ['orders.create', 'orders.update', 'orders.delete', 'orders.restore', 'orders.import'];

describe('seedDefaultRole', () => {
  it('a NEW Staff role gets exactly the catalog Staff defaults, none of the order CRUD keys', async () => {
    const f = fakeDb();
    const r = await seedDefaultRole(f.db, spec('staff'), PERMS, CATALOG_KEYS);
    expect(r.created).toBe(true);
    expect(f.keysOf('staff')).toEqual([...(DEFAULT_ROLE_PERMISSIONS['staff'] as string[])].sort());
    for (const k of CRUD) expect(f.keysOf('staff')).not.toContain(k);
  });

  it('a NEW Admin role gets exactly the catalog Admin defaults, including all five CRUD keys', async () => {
    const f = fakeDb();
    await seedDefaultRole(f.db, spec('admin'), PERMS, CATALOG_KEYS);
    expect(f.keysOf('admin')).toEqual([...(DEFAULT_ROLE_PERMISSIONS['admin'] as string[])].sort());
    for (const k of CRUD) expect(f.keysOf('admin')).toContain(k);
  });

  it('an EXISTING Staff role keeps exactly its grants: nothing added, a revoked key is not re-granted', async () => {
    const f = fakeDb();
    await seedDefaultRole(f.db, spec('staff'), PERMS, CATALOG_KEYS);
    f.grants.delete('role:staff|perm:orders.ship'); // a Super Admin revoked it
    f.grants.add('role:staff|perm:orders.update'); // ...and granted another
    const before = f.keysOf('staff');
    const r = await seedDefaultRole(f.db, spec('staff'), PERMS, CATALOG_KEYS);
    expect(r.created).toBe(false);
    expect(r.granted).toBe(0);
    expect(f.keysOf('staff')).toEqual(before);
    expect(f.keysOf('staff')).not.toContain('orders.ship');
    expect(f.keysOf('staff')).toContain('orders.update');
  });

  it('an EXISTING Admin role is not widened by a re-run', async () => {
    const f = fakeDb();
    f.roles.set('admin', { id: 'role:admin', name: 'Admin', slug: 'admin', description: 'x', isSystem: false });
    f.grants.add('role:admin|perm:products.view'); // an older, narrower Admin
    await seedDefaultRole(f.db, spec('admin'), PERMS, CATALOG_KEYS);
    expect(f.keysOf('admin')).toEqual(['products.view']);
  });

  it('the protected system role is topped up with every catalogued permission', async () => {
    const f = fakeDb();
    f.roles.set('super-admin', { id: 'role:super-admin', name: 'x', slug: 'super-admin', description: 'x', isSystem: true });
    const sa = { name: 'Super Admin', slug: 'super-admin', description: 'all', isSystem: true, permissions: '*' as const };
    await seedDefaultRole(f.db, sa, PERMS, CATALOG_KEYS);
    expect(f.keysOf('super-admin')).toEqual([...CATALOG_KEYS].sort());
  });

  it('Super Admin gets platform view/manage while Admin and Staff defaults do not', async () => {
    const f = fakeDb();
    const sa = { name: 'Super Admin', slug: 'super-admin', description: 'all', isSystem: true, permissions: '*' as const };
    await seedDefaultRole(f.db, sa, PERMS, CATALOG_KEYS);
    await seedDefaultRole(f.db, spec('admin'), PERMS, CATALOG_KEYS);
    await seedDefaultRole(f.db, spec('staff'), PERMS, CATALOG_KEYS);

    for (const key of ['platform.features.view', 'platform.features.manage']) {
      expect(f.keysOf('super-admin')).toContain(key);
      expect(f.keysOf('admin')).not.toContain(key);
      expect(f.keysOf('staff')).not.toContain(key);
    }
  });

  it('re-running system-role provisioning tops up missing platform grants without duplicate joins or touching custom grants', async () => {
    const f = fakeDb();
    const sa = { name: 'Super Admin', slug: 'super-admin', description: 'all', isSystem: true, permissions: '*' as const };
    f.roles.set('super-admin', { id: 'role:super-admin', name: 'Super Admin', slug: 'super-admin', description: 'x', isSystem: true });
    f.roles.set('admin', { id: 'role:admin', name: 'Admin', slug: 'admin', description: 'x', isSystem: false });
    f.grants.add('role:admin|perm:platform.features.view'); // explicit existing custom grant is preserved
    f.grants.delete('role:super-admin|perm:platform.features.view');

    await seedDefaultRole(f.db, sa, PERMS, CATALOG_KEYS);
    const countAfterRepair = f.grants.size;
    await seedDefaultRole(f.db, sa, PERMS, CATALOG_KEYS);

    expect(f.keysOf('super-admin')).toContain('platform.features.view');
    expect(f.keysOf('super-admin')).toContain('platform.features.manage');
    expect(f.keysOf('admin')).toEqual(['platform.features.view']);
    expect(f.grants.size).toBe(countAfterRepair);
  });

  it('reactivates an existing Super Admin RBAC role so permission guards can resolve its system grants', async () => {
    const f = fakeDb();
    f.roles.set('super-admin', { id: 'role:super-admin', name: 'Super Admin', slug: 'super-admin', description: 'x', isSystem: true, isActive: false });
    const sa = { name: 'Super Admin', slug: 'super-admin', description: 'all', isSystem: true, permissions: '*' as const };
    await seedDefaultRole(f.db, sa, PERMS, CATALOG_KEYS);
    expect(f.roles.get('super-admin')?.isActive).toBe(true);
    expect(f.keysOf('super-admin')).toEqual([...CATALOG_KEYS].sort());
  });

  it('skips permission keys that have no row, instead of failing', async () => {
    const f = fakeDb();
    const r = await seedDefaultRole(f.db, { ...spec('staff'), permissions: ['orders.view', 'no.such.key'] }, PERMS, CATALOG_KEYS);
    expect(r.granted).toBe(1);
  });
});
