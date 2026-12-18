/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AbandonedCartController } from '../abandoned-carts/abandoned-cart.controller';
import { PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';

// Phase 10B must sit NEXT TO Phase 10A and Phase 09, not inside them.
const root = process.cwd();
const read = (p: string) => readFileSync(join(root, p), 'utf8');

describe('Phase 10A / Phase 09 are untouched by Phase 10B', () => {
  it('Phase 10A keeps its own permissions and routes, separate from incomplete_checkouts.*', () => {
    const keys = Object.getOwnPropertyNames(AbandonedCartController.prototype).filter((n) => n !== 'constructor')
      .flatMap((n) => Reflect.getMetadata(PERMISSIONS_KEY, (AbandonedCartController.prototype as any)[n]) ?? []);
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) expect(k).toMatch(/^abandoned_carts\./);
  });
  it('the 10B module does not edit 10A or order code: it only imports from it', () => {
    const files = ['incomplete-checkout.service.ts', 'incomplete-checkout.dispatcher.ts', 'incomplete-checkout.controller.ts'];
    for (const f of files) {
      const src = read(`src/modules/incomplete-checkouts/${f}`);
      expect(src).not.toMatch(/abandonedCartRecovery\.(create|update|delete)/);
      expect(src).not.toMatch(/prisma\.order\.(create|update|delete)/);
    }
  });
  it('10A uses its own advisory lock; 10B uses a different one', () => {
    expect(read('src/modules/abandoned-carts/abandoned-cart.dispatcher.ts')).toContain('7_351_001');
    expect(read('src/modules/incomplete-checkouts/incomplete-checkout.dispatcher.ts')).toContain('7_351_002');
  });
  it('the 10B migrations are additive only (no DROP / ALTER of existing tables, no data rewrite)', () => {
    for (const m of ['20270102010000_incomplete_checkout_recovery', '20270102020000_incomplete_checkout_permissions']) {
      const sql = read(`prisma/migrations/${m}/migration.sql`).split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
      expect(sql).not.toMatch(/\bDROP\s+(TABLE|COLUMN|TYPE|INDEX)\b/i);
      expect(sql).not.toMatch(/\bDELETE\s+FROM\b|\bTRUNCATE\b/i);
      expect(sql).not.toMatch(/ALTER\s+TABLE\s+"(?!incomplete_checkout)/i);
    }
  });
  it('the order import / CRUD sources do not mention incomplete checkouts (Phase 09 stays intact)', () => {
    for (const f of ['src/modules/orders/orders.service.ts', 'src/modules/orders/orders.controller.ts']) {
      expect(read(f)).not.toMatch(/incomplete[-_ ]?checkout/i);
    }
  });
});
