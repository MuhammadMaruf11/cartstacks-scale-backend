-- PHASE 11CC: ORDER SOFT DELETE + RESTORE, PRICING-EDIT PERMISSION.
-- Strictly additive: three nullable columns (catalog-only change, no table rewrite) and one index on "orders", plus two
-- permission rows. No existing column, row, constraint or index is altered or removed; nothing is back-filled (every
-- existing order stays live: "deletedAt" IS NULL).

-- AlterTable
ALTER TABLE "orders"
  ADD COLUMN "deletedAt" TIMESTAMP(3),
  ADD COLUMN "deletedById" TEXT,
  ADD COLUMN "deleteReason" VARCHAR(500);

-- CreateIndex
CREATE INDEX "orders_deletedAt_idx" ON "orders"("deletedAt");

-- Permissions (additive, idempotent). Default assignment: super-admin + admin ONLY. Staff and custom roles get NOTHING
-- by default; a Super Admin grants them from the Roles screen. Permission caches have a 5 minute TTL.
INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'orders.restore',      'Orders', 'orders', 'restore',      'Restore a soft-deleted order (it comes back as CANCELLED; stock is never touched). Sensitive: not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'orders.edit_pricing', 'Orders', 'orders', 'edit_pricing', 'Override item unit prices, discount and delivery charge when editing an order. Sensitive: not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" IN ('orders.restore', 'orders.edit_pricing')
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
