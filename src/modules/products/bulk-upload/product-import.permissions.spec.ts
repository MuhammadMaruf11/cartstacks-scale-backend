import { Reflector } from '@nestjs/core';
import { ForbiddenException } from '@nestjs/common';
import { PermissionsGuard } from '../../../common/guards/permissions.guard';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSION_CATALOG } from '../../rbac/permission-catalog';
import { ProductImportController } from './product-import.controller';
import { BulkUploadController } from './bulk-upload.controller';
import { ProductExportController } from './product-export.controller';

// Reads the REAL decorators of the real controllers (same approach as orders.import-permissions.spec.ts).
function runGuard(controller: any, handler: string, owned: string[]) {
  const perms: any = {
    userHasAnyPermission: async (_u: string, keys: string[]) => keys.some((k) => owned.includes(k)),
    userHasAllPermissions: async (_u: string, keys: string[]) => keys.every((k) => owned.includes(k)),
  };
  const guard = new PermissionsGuard(new Reflector(), perms);
  const ctx: any = {
    getHandler: () => controller.prototype[handler],
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u1' } }) }),
  };
  return guard.canActivate(ctx);
}

describe('products.import permission (Phase 11B)', () => {
  it('exists in the catalog, is an Admin default and is NOT a Staff default', () => {
    expect(PERMISSION_CATALOG.map((p) => p.key)).toContain('products.import');
    expect(DEFAULT_ROLE_PERMISSIONS['admin'] as string[]).toContain('products.import');
    expect(DEFAULT_ROLE_PERMISSIONS['staff'] as string[]).not.toContain('products.import');
    expect(DEFAULT_ROLE_PERMISSIONS['staff'] as string[]).not.toContain('products.create');
  });

  const handlers = ['template', 'sample', 'preview', 'list', 'get', 'rows', 'failedRows', 'errorReport', 'confirm', 'retry', 'discard'];
  it.each(handlers)('route %s rejects a user without products.import and allows one with it', async (h) => {
    await expect(runGuard(ProductImportController, h, ['products.view', 'products.create', 'products.update'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(ProductImportController, h, ['products.import'])).resolves.toBe(true);
  });

  it('the legacy create-only upload needs BOTH products.create and products.import', async () => {
    await expect(runGuard(BulkUploadController, 'upload', ['products.create'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(BulkUploadController, 'upload', ['products.import'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(BulkUploadController, 'upload', ['products.create', 'products.import'])).resolves.toBe(true);
  });

  it('the migration is additive and grants only super-admin/admin', () => {
    const sql = require('node:fs').readFileSync(
      require('node:path').join(__dirname, '../../../../prisma/migrations/20270104010000_product_csv_import/migration.sql'),
      'utf8',
    );
    expect(sql).toContain("'products.import'");
    expect(sql).toContain("r.\"slug\" IN ('super-admin', 'admin')");
    expect(sql).not.toMatch(/DROP |ALTER TABLE "(products|product_variations|inventory|stock_ledgers)"/i);
  });
});

describe('products.export permission and Phase 12A routes', () => {
  it('exists in the catalog, is an Admin default, and is NOT a Staff default', () => {
    expect(PERMISSION_CATALOG.map((p) => p.key)).toContain('products.export');
    expect(DEFAULT_ROLE_PERMISSIONS['admin'] as string[]).toContain('products.export');
    expect(DEFAULT_ROLE_PERMISSIONS['staff'] as string[]).not.toContain('products.export');
  });

  it('export needs products.export AND products.view (either one alone is refused; import does not imply it)', async () => {
    await expect(runGuard(ProductExportController, 'export', ['products.export'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(ProductExportController, 'export', ['products.view'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(ProductExportController, 'export', ['products.import', 'products.create', 'products.update'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(ProductExportController, 'export', [])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(ProductExportController, 'export', ['products.export', 'products.view'])).resolves.toBe(true);
  });

  it('import routes are NOT unlocked by products.export', async () => {
    for (const h of ['preview', 'confirm', 'errorReport', 'template', 'sample']) {
      await expect(runGuard(ProductImportController, h, ['products.export', 'products.view'])).rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it('the field guide is open to either an importer or an exporter, and to nobody else', async () => {
    await expect(runGuard(ProductImportController, 'fieldGuide', ['products.view'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(ProductImportController, 'fieldGuide', ['products.import'])).resolves.toBe(true);
    await expect(runGuard(ProductImportController, 'fieldGuide', ['products.export'])).resolves.toBe(true);
  });

  it('the 12A migration is additive, idempotent and grants only super-admin/admin', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const sql: string = fs.readFileSync(
      path.join(__dirname, '../../../../prisma/migrations/20270113010000_product_csv_export_and_import_summary/migration.sql'),
      'utf8',
    );
    expect(sql).toContain("'products.export'");
    expect(sql).toContain("r.\"slug\" IN ('super-admin', 'admin')");
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "summary"');
    expect(sql).toContain('ON CONFLICT');
    const code = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE)\b/i);
    expect(code).not.toMatch(/ALTER TABLE "(products|product_variations|inventory|stock_ledgers|orders|payments)"/i);
  });
});
