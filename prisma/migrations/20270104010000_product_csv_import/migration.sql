-- PHASE 11B: PRODUCT CSV BULK IMPORT (preview -> confirm -> retry) + products.import permission.
-- Additive only: two enums, two new tables, indexes, FKs and one permission row. No existing column, row or
-- index is modified or removed.

-- CreateEnum
CREATE TYPE "ProductImportBatchStatus" AS ENUM ('PREVIEWED', 'PROCESSING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ProductImportRowStatus" AS ENUM ('VALID', 'INVALID', 'PROCESSING', 'CREATED', 'UPDATED', 'SKIPPED', 'FAILED');

-- CreateTable
CREATE TABLE "product_import_batches" (
    "id" TEXT NOT NULL,
    "fileName" VARCHAR(255) NOT NULL,
    "fileHash" VARCHAR(64) NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "status" "ProductImportBatchStatus" NOT NULL DEFAULT 'PREVIEWED',
    "totalLines" INTEGER NOT NULL DEFAULT 0,
    "totalProducts" INTEGER NOT NULL DEFAULT 0,
    "validRows" INTEGER NOT NULL DEFAULT 0,
    "invalidRows" INTEGER NOT NULL DEFAULT 0,
    "createdRows" INTEGER NOT NULL DEFAULT 0,
    "updatedRows" INTEGER NOT NULL DEFAULT 0,
    "skippedRows" INTEGER NOT NULL DEFAULT 0,
    "failedRows" INTEGER NOT NULL DEFAULT 0,
    "warnings" JSONB,
    "lockedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_import_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_import_rows" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "groupIndex" INTEGER NOT NULL,
    "lines" JSONB NOT NULL,
    "productSku" VARCHAR(255),
    "productName" VARCHAR(255),
    "action" VARCHAR(10),
    "status" "ProductImportRowStatus" NOT NULL,
    "errors" JSONB,
    "raw" JSONB NOT NULL,
    "productId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_import_rows_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "product_import_batches_createdAt_idx" ON "product_import_batches"("createdAt");
CREATE INDEX "product_import_batches_fileHash_idx" ON "product_import_batches"("fileHash");
CREATE UNIQUE INDEX "product_import_rows_batchId_groupIndex_key" ON "product_import_rows"("batchId", "groupIndex");
CREATE INDEX "product_import_rows_batchId_status_idx" ON "product_import_rows"("batchId", "status");
CREATE INDEX "product_import_rows_productId_idx" ON "product_import_rows"("productId");

-- AddForeignKey
ALTER TABLE "product_import_batches" ADD CONSTRAINT "product_import_batches_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "product_import_rows" ADD CONSTRAINT "product_import_rows_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "product_import_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- PERMISSION: products.import (idempotent, additive)
--   super-admin : granted (system roles also resolve to every active permission)
--   admin       : granted (the default Admin role receives every catalog permission)
--   staff       : NONE. Custom roles are not touched; grant from the Roles screen.
INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'products.import', 'Products', 'products', 'import', 'Bulk import products from CSV files (preview, confirm, retry). Can create and update products by SKU. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" = 'products.import'
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
