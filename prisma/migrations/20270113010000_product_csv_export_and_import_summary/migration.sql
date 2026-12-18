-- PHASE 12A: product CSV export + richer import preview. ADDITIVE ONLY and idempotent.
--   * products.export permission row (granted to super-admin and the default admin role only; Staff and every custom
--     role are NOT touched — grant it from the Roles screen).
--   * product_import_batches.summary : JSONB, preview/result counters (new/existing products and variations, SKU warnings).
--   * product_import_rows.stats      : JSONB, per-product variation counters used to build that summary.
-- No existing column, row, index or constraint is modified or removed. No inventory / stock-ledger / order / payment /
-- accounting table is touched.

ALTER TABLE "product_import_batches" ADD COLUMN IF NOT EXISTS "summary" JSONB;
ALTER TABLE "product_import_rows" ADD COLUMN IF NOT EXISTS "stats" JSONB;

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'products.export', 'Products', 'products', 'export', 'Export products (all, selected or filtered) to CSV, including variations and pricing. Cost price is only included for users who can manage prices. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" = 'products.export'
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
