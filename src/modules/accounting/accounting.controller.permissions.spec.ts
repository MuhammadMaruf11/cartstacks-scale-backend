import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Jest runs from the backend root (npm test); paths are resolved from there.
const MOD = join(process.cwd(), 'src/modules/accounting');

// Authorization lives in the backend. This guards against a route being added
// to a financial controller WITHOUT a @RequirePermissions(...) line (the global
// PermissionsGuard only enforces what is declared).
function routes(file: string) {
  const src = readFileSync(join(MOD, file), 'utf8');
  const out: { handler: string; block: string }[] = [];
  const re = /((?:\s*@[A-Za-z]+\([^)]*\)\n)+)\s*(?:async\s+)?([a-zA-Z]+)\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (/@(Get|Post|Patch|Put|Delete)\(/.test(m[1])) out.push({ handler: m[2], block: m[1] });
  }
  return out;
}

describe('financial controllers declare a permission on EVERY route', () => {
  it('AccountingController', () => {
    const r = routes('accounting.controller.ts');
    expect(r.length >= 11).toBe(true);
    for (const x of r) expect(`${x.handler}: ${/@RequirePermissions\(/.test(x.block)}`).toBe(`${x.handler}: true`);
  });
  it('PaymentsController', () => {
    const r = routes('../payments/payments.controller.ts');
    expect(r.length).toBe(5);
    for (const x of r) expect(`${x.handler}: ${/@RequirePermissions\(/.test(x.block)}`).toBe(`${x.handler}: true`);
  });
  it('write endpoints use the narrow keys (not just accounting.view)', () => {
    const src = readFileSync(join(MOD, 'accounting.controller.ts'), 'utf8');
    expect(src).toMatch(/@RequirePermissions\('accounting.expenses.create'\)\s+createExpense/);
    expect(src).toMatch(/@RequirePermissions\('accounting.expenses.update'\)\s+updateExpense/);
    expect(src).toMatch(/@RequirePermissions\('accounting.expenses.void'\)\s+voidExpense/);
    expect(src).toMatch(/@RequirePermissions\('accounting.export'\)\s+async export/);
  });
  it('the refund key is enforced inside the payments controller (it depends on the request body)', () => {
    const src = readFileSync(join(MOD, '../payments/payments.controller.ts'), 'utf8');
    expect(src).toMatch(/payments\.refund/);
    expect(src).toMatch(/userHasAnyPermission\(actorId, \[key\]\)/);
  });
  it('the new keys exist in the seeded catalog and the Staff role gets none of them', () => {
    const cat = readFileSync(join(MOD, '../rbac/permission-catalog.ts'), 'utf8');
    for (const k of ['accounting.view', 'accounting.export', 'accounting.expenses.create', 'accounting.expenses.update', 'accounting.expenses.void', 'payments.record', 'payments.refund']) {
      expect(cat.includes(`key: '${k}'`)).toBe(true);
    }
    const staff = cat.slice(cat.indexOf('staff: ['));
    expect(staff).not.toMatch(/accounting|payments\./);
  });
});
