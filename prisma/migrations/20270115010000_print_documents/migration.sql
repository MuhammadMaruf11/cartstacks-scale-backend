-- PHASE 12C-A - Print documents (invoice batch, picking checklist, shipping label). ADDITIVE ONLY: one new table and one
-- permission row. No existing table, column or row is modified or removed.
--
--   super-admin : granted (also implicit: system roles resolve to every active permission)
--   admin       : granted
--   staff       : granted (staff already hold orders.view, which shows everything these documents print)
-- Custom roles created by an admin are NOT touched; grant "orders.print" from the Roles screen.
-- Permission caches are per-user with a 5 minute TTL: logged-in admins may need to wait or re-login.

CREATE TABLE "order_print_logs" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "documentType" VARCHAR(20) NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderNumber" VARCHAR(120) NOT NULL,
    "printedById" TEXT,
    "printedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_print_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "order_print_logs_orderId_documentType_idx" ON "order_print_logs"("orderId", "documentType");
CREATE INDEX "order_print_logs_batchId_idx" ON "order_print_logs"("batchId");
CREATE INDEX "order_print_logs_printedAt_idx" ON "order_print_logs"("printedAt");

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'orders.print', 'Orders', 'orders', 'print', 'Print order documents: invoices, picking checklists and shipping labels (single or bulk). Every print is logged', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" = 'orders.print'
WHERE r."slug" IN ('super-admin', 'admin', 'staff')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
