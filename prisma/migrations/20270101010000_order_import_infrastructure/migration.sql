-- THIRD-PARTY BULK ORDER IMPORT (generic infrastructure) + orders.import permission.
-- Additive only: new enums, two new tables, new NULLable columns on "orders", a UNIQUE index, and one
-- permission row. No existing column, row or index is modified or removed.
-- (importSource, externalOrderId) UNIQUE: Postgres treats NULLs as distinct, so website/manual orders
-- (both NULL) never collide, while one external order can exist at most once per source.

-- CreateEnum
CREATE TYPE "OrderImportBatchStatus" AS ENUM ('PREVIEWED', 'PROCESSING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OrderImportRowStatus" AS ENUM ('VALID', 'INVALID', 'DUPLICATE', 'IMPORTED', 'FAILED');

-- AlterTable
ALTER TABLE "orders"
  ADD COLUMN "importSource" VARCHAR(60),
  ADD COLUMN "externalOrderId" VARCHAR(120),
  ADD COLUMN "importBatchId" TEXT,
  ADD COLUMN "importRowId" TEXT,
  ADD COLUMN "externalPaymentStatus" VARCHAR(60),
  ADD COLUMN "externalStatus" VARCHAR(60),
  ADD COLUMN "importedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "order_import_batches" (
    "id" TEXT NOT NULL,
    "source" VARCHAR(60) NOT NULL,
    "adapter" VARCHAR(60) NOT NULL,
    "fileName" VARCHAR(255) NOT NULL,
    "fileHash" VARCHAR(64) NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "status" "OrderImportBatchStatus" NOT NULL DEFAULT 'PREVIEWED',
    "totalRows" INTEGER NOT NULL DEFAULT 0,
    "validRows" INTEGER NOT NULL DEFAULT 0,
    "invalidRows" INTEGER NOT NULL DEFAULT 0,
    "duplicateRows" INTEGER NOT NULL DEFAULT 0,
    "importedRows" INTEGER NOT NULL DEFAULT 0,
    "failedRows" INTEGER NOT NULL DEFAULT 0,
    "lockedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "order_import_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_import_rows" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "rowNumber" INTEGER NOT NULL,
    "externalOrderId" VARCHAR(120),
    "status" "OrderImportRowStatus" NOT NULL,
    "errors" JSONB,
    "raw" JSONB NOT NULL,
    "normalized" JSONB,
    "orderId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_import_rows_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "order_import_batches_createdAt_idx" ON "order_import_batches"("createdAt");
CREATE INDEX "order_import_batches_source_fileHash_idx" ON "order_import_batches"("source", "fileHash");
CREATE UNIQUE INDEX "order_import_rows_batchId_rowNumber_key" ON "order_import_rows"("batchId", "rowNumber");
CREATE INDEX "order_import_rows_batchId_status_idx" ON "order_import_rows"("batchId", "status");
CREATE INDEX "order_import_rows_orderId_idx" ON "order_import_rows"("orderId");
CREATE UNIQUE INDEX "orders_importSource_externalOrderId_key" ON "orders"("importSource", "externalOrderId");
CREATE INDEX "orders_importBatchId_idx" ON "orders"("importBatchId");

-- AddForeignKey
ALTER TABLE "order_import_batches" ADD CONSTRAINT "order_import_batches_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "order_import_rows" ADD CONSTRAINT "order_import_rows_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "order_import_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- PERMISSION: orders.import (idempotent, additive)
--   super-admin : granted (also implicit: system roles resolve to every active permission)
--   admin       : granted (the default Admin role receives every catalog permission)
--   staff       : NONE. Custom roles are not touched; grant from the Roles screen.
-- Permission caches are per-user with a 5 minute TTL: logged-in admins may need to wait or re-login.
INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'orders.import', 'Orders', 'orders', 'import', 'Import third-party orders from CSV files (preview, confirm, retry). Imported orders never move stock or payments. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" = 'orders.import'
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
