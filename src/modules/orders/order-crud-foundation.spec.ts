import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSION_CATALOG } from '../rbac/permission-catalog';

// PHASE 11EA — order CRUD permission foundation. Pure file/catalog checks (no Nest, no database), so a drift between
// the catalog, the migrations, the seed and the controllers fails here instead of in production.

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const CRUD_KEYS = ['orders.create', 'orders.update', 'orders.delete', 'orders.restore', 'orders.import'];
const catalog = new Map(PERMISSION_CATALOG.map((p) => [p.key, p]));

describe('11EA order CRUD permission keys', () => {
  it.each(CRUD_KEYS)('%s is in the catalog under module Orders', (k) => {
    expect(catalog.has(k)).toBe(true);
    expect(catalog.get(k)!.module).toBe('Orders');
  });

  it('Staff holds none of the CRUD keys by default; Admin holds all; Super Admin is the wildcard', () => {
    const staff = DEFAULT_ROLE_PERMISSIONS['staff'] as string[];
    const admin = DEFAULT_ROLE_PERMISSIONS['admin'] as string[];
    for (const k of CRUD_KEYS) {
      expect(staff).not.toContain(k);
      expect(admin).toContain(k);
    }
    expect(DEFAULT_ROLE_PERMISSIONS['super-admin']).toBe('*');
  });
});

describe('11EA every CRUD key has a migration that creates its permission row', () => {
  const dirs = readdirSync(join(ROOT, 'prisma/migrations')).filter((d) => /^\d{14}_/.test(d));
  const allSql = dirs.map((d) => read(`prisma/migrations/${d}/migration.sql`)).join('\n');
  it.each(CRUD_KEYS)('%s is inserted by some migration (production does not run the seed)', (k) => {
    expect(allSql).toMatch(new RegExp(`'${k.replace('.', '\\.')}',\\s*'Orders',\\s*'orders'`));
  });
});

describe('11EA foundation migration is additive, idempotent and never touches role grants', () => {
  const sql = read('prisma/migrations/20270108010000_order_crud_permission_foundation/migration.sql');
  const code = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  it('creates orders.create and orders.update with ON CONFLICT DO NOTHING', () => {
    expect(code).toMatch(/'orders\.create'/);
    expect(code).toMatch(/'orders\.update'/);
    expect(code).toMatch(/ON CONFLICT \("key"\) DO NOTHING/);
  });
  it('does not change schema, delete rows, or grant/revoke any role permission', () => {
    const noStrings = code.replace(/'(?:[^']|'')*'/g, "''"); // ignore words inside description text
    expect(noStrings).not.toMatch(/\b(CREATE|ALTER|DROP|TRUNCATE)\b|DELETE FROM/i);
    expect(code).not.toMatch(/rbac_role_permissions/);
    expect(code).not.toMatch(/'staff'/);
  });
  it('only rewrites orders.delete when it still has the exact old description', () => {
    expect(code).toMatch(/WHERE "key" = 'orders\.delete'\s+AND "description" = 'Permanently delete/);
  });
  it("the orders.delete description it writes equals the catalog's", () => {
    const m = /SET "description" = '((?:[^']|'')*)'/.exec(code);
    expect(m).not.toBeNull();
    expect(m![1].replace(/''/g, "'")).toBe(catalog.get('orders.delete')!.description);
  });
});

describe('11EA seed uses the catalog defaults (single source of truth)', () => {
  const seed = read('prisma/seed.ts');
  it('does not hard-code order permissions for the default roles', () => {
    expect(seed).toContain("DEFAULT_ROLE_PERMISSIONS['staff']");
    expect(seed).toContain("DEFAULT_ROLE_PERMISSIONS['admin']");
    expect(seed).not.toMatch(/\[\s*'orders\.view',\s*'orders\.update'\s*\]/);
  });
  it('applies default grants through seedDefaultRole (grants only when a role is first created)', () => {
    expect(seed).toContain('seedDefaultRole(');
    // the old per-key loop that re-granted defaults on every run must not come back
    expect(seed).not.toMatch(/permissionByKey\.get\(key\)/);
  });
});

describe('11EA controllers: each CRUD key guards its route', () => {
  const orders = read('src/modules/orders/orders.controller.ts');
  const imports = read('src/modules/orders/import/order-import.controller.ts');
  const guardOf = (src: string, route: string) => {
    const i = src.indexOf(route);
    expect(i).toBeGreaterThan(-1);
    const block = src.slice(src.lastIndexOf('@Roles(', i), i);
    return /@Require(?:All)?Permissions\(([^)]*)\)/.exec(block)?.[1] ?? '';
  };
  it('create / update / delete / restore / import', () => {
    expect(guardOf(orders, "@Post('admin')")).toContain("'orders.create'");
    expect(guardOf(orders, "@Patch(':id')")).toContain("'orders.update'");
    expect(guardOf(orders, "@Delete(':id')")).toContain("'orders.delete'");
    expect(guardOf(orders, "@Post(':id/restore')")).toContain("'orders.restore'");
    expect(guardOf(imports, "@Post('preview')")).toContain("'orders.import'");
    expect(guardOf(imports, "@Post(':id/confirm')")).toContain("'orders.import'");
  });
  it('every order permission key used in a controller exists in the catalog', () => {
    const used = new Set<string>();
    for (const f of ['orders.controller.ts', 'orders-bulk.controller.ts', 'import/order-import.controller.ts']) {
      for (const m of read(`src/modules/orders/${f}`).matchAll(/'(orders\.[a-z_]+)'/g)) used.add(m[1]);
    }
    for (const k of used) expect(catalog.has(k)).toBe(true);
  });
});
