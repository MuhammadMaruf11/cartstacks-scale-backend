import { PERMISSION_CATALOG, DEFAULT_ROLE_PERMISSIONS } from '../rbac/permission-catalog';

// PHASE 12C-A - orders.print is a real catalog permission, granted to Admin and Staff by default (Staff already hold
// orders.view, which shows everything these documents print), and the migration grants exactly the same roles.
describe('orders.print permission', () => {
  it('is in the catalog under Orders and in the admin / staff defaults', () => {
    expect(PERMISSION_CATALOG.map((p) => p.key)).toContain('orders.print');
    expect(DEFAULT_ROLE_PERMISSIONS['admin'] as string[]).toContain('orders.print');
    expect(DEFAULT_ROLE_PERMISSIONS['staff'] as string[]).toContain('orders.print');
  });
});
