-- PHASE 12CE: bulk invoice sending. ADDITIVE ONLY: one new table, one permission row and its role grants. No existing table,
-- column, constraint or row is modified.
--
--   invoice_deliveries   one row per (invoice, recipient address) that was emailed: status (SENDING / SENT / FAILED / UNKNOWN), attempts,
--                        provider message id, redacted error, who requested it and when. The UNIQUE dedupeKey is what stops two
--                        concurrent sends of the same invoice to the same address. Plain columns, no foreign keys (like
--                        order_print_logs), so the delivery history survives the order being deleted or offloaded.
--   invoices.send        email invoices (single / bulk) and retry failed sends. Contains customer data, so it is granted to
--                        super-admin and admin only; grant it to a Staff role deliberately in the role editor.
-- Idempotent where it can be (permission rows). Permission caches are per user (5 minute TTL): logged-in admins may need to wait
-- or sign in again.

CREATE TABLE "invoice_deliveries" (
    "id" TEXT NOT NULL,
    "batchId" VARCHAR(64) NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "invoiceNumber" VARCHAR(120) NOT NULL,
    "orderNumber" VARCHAR(120) NOT NULL,
    "channel" VARCHAR(20) NOT NULL DEFAULT 'EMAIL',
    "recipient" VARCHAR(254) NOT NULL,
    "dedupeKey" VARCHAR(400),
    "status" VARCHAR(20) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "providerId" VARCHAR(40),
    "providerMessageId" VARCHAR(300),
    "errorCode" VARCHAR(60),
    "errorMessage" VARCHAR(300),
    "requestedById" TEXT,
    "requestId" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "lastAttemptAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "invoice_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "invoice_deliveries_dedupeKey_key" ON "invoice_deliveries"("dedupeKey");
CREATE INDEX "invoice_deliveries_invoiceId_createdAt_idx" ON "invoice_deliveries"("invoiceId", "createdAt");
CREATE INDEX "invoice_deliveries_batchId_idx" ON "invoice_deliveries"("batchId");
CREATE INDEX "invoice_deliveries_orderId_idx" ON "invoice_deliveries"("orderId");
CREATE INDEX "invoice_deliveries_status_updatedAt_idx" ON "invoice_deliveries"("status", "updatedAt");

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'invoices.send', 'Invoices', 'invoices', 'send', 'Email invoices to customers, single or in bulk, and retry failed sends (also needs orders.view or invoices.view). Sending a missing invoice also needs invoices.manage. Every send is recorded in the delivery history and the audit log. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" = 'invoices.send'
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
