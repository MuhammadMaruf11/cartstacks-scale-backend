-- PHASE 11EA: ORDER CRUD PERMISSION FOUNDATION.
-- Additive and idempotent. Changes NO role assignment and NO schema (no tables/columns/indexes/enums).
--
-- WHY: the five order CRUD keys are orders.create, orders.update, orders.delete, orders.restore, orders.import.
-- delete / restore / import already have migrations, but orders.create and orders.update were only ever created by
-- prisma/seed.ts, which production does NOT run (start:prod = migrate deploy). Super Admin resolves to every ACTIVE
-- permission ROW THAT EXISTS, so a database without these two rows could not show or grant them on the Roles screen.
--   1. Guarantee the orders.create and orders.update rows exist (ON CONFLICT DO NOTHING: existing rows, including any
--      description or isActive an admin changed, are left exactly as they are).
--   2. Correct the stale description of orders.delete. 20261231010000 stored "Permanently delete ...", but since 11CC
--      the delete is a soft delete that can be restored. The UPDATE matches the exact old text only, so a description
--      edited by an admin is never overwritten.
--
-- Deliberately NOT done here:
--   * No role_permissions rows are inserted or removed. Existing Admin/Staff/custom roles keep exactly what they have;
--     Staff gets nothing new. (Grants of create/update to roles already exist wherever a Super Admin made them.)
-- Permission caches are per-user with a 5 minute TTL.

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'orders.create', 'Orders', 'orders', 'create', 'Manually create an order', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'orders.update', 'Orders', 'orders', 'update', 'Edit order details', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

UPDATE "rbac_permissions"
SET "description" = 'Delete (soft-delete) a cancelled order; history and stock ledger are kept and it can be restored. Separate from orders.cancel. Sensitive: not granted to Staff by default',
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'orders.delete'
  AND "description" = 'Permanently delete a cancelled order record. Separate from orders.cancel. Sensitive: not granted to Staff by default';
