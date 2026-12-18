-- PHASE 11EF — CSV bulk order management. ADDITIVE ONLY: two enums and three new tables (no existing table, column or
-- row is touched). Do NOT run against an existing database without reviewing it first.

CREATE TYPE "OrderBulkBatchStatus" AS ENUM ('PREVIEWED', 'PROCESSING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED');
CREATE TYPE "OrderBulkOrderStatus" AS ENUM ('VALID', 'INVALID', 'UNCHANGED', 'PROCESSING', 'CREATED', 'UPDATED', 'DELETED', 'PARTIAL', 'FAILED');

CREATE TABLE "order_bulk_batches" (
    "id" TEXT NOT NULL,
    "fileName" VARCHAR(255) NOT NULL,
    "fileHash" VARCHAR(64) NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "status" "OrderBulkBatchStatus" NOT NULL DEFAULT 'PREVIEWED',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "totalRows" INTEGER NOT NULL DEFAULT 0,
    "totalOrders" INTEGER NOT NULL DEFAULT 0,
    "createOps" INTEGER NOT NULL DEFAULT 0,
    "updateOps" INTEGER NOT NULL DEFAULT 0,
    "deleteOps" INTEGER NOT NULL DEFAULT 0,
    "validOrders" INTEGER NOT NULL DEFAULT 0,
    "invalidOrders" INTEGER NOT NULL DEFAULT 0,
    "unchangedOrders" INTEGER NOT NULL DEFAULT 0,
    "createdOrders" INTEGER NOT NULL DEFAULT 0,
    "updatedOrders" INTEGER NOT NULL DEFAULT 0,
    "deletedOrders" INTEGER NOT NULL DEFAULT 0,
    "partialOrders" INTEGER NOT NULL DEFAULT 0,
    "failedOrders" INTEGER NOT NULL DEFAULT 0,
    "warnings" JSONB,
    "lockedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "order_bulk_batches_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "order_bulk_rows" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "rowNumber" INTEGER NOT NULL,
    "groupIndex" INTEGER NOT NULL,
    "cells" JSONB NOT NULL,

    CONSTRAINT "order_bulk_rows_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "order_bulk_orders" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "groupIndex" INTEGER NOT NULL,
    "operation" VARCHAR(10),
    "platformName" VARCHAR(60),
    "platformOrderId" VARCHAR(120),
    "orderNumber" VARCHAR(120),
    "rowNumbers" INTEGER[],
    "status" "OrderBulkOrderStatus" NOT NULL,
    "errors" JSONB,
    "warnings" JSONB,
    "summary" JSONB,
    "changes" JSONB,
    "orderId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "processedAt" TIMESTAMP(3),
    "payloadScrubbedAt" TIMESTAMP(3),

    CONSTRAINT "order_bulk_orders_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "order_bulk_batches_createdAt_idx" ON "order_bulk_batches"("createdAt");
CREATE INDEX "order_bulk_batches_fileHash_idx" ON "order_bulk_batches"("fileHash");
CREATE UNIQUE INDEX "order_bulk_rows_batchId_rowNumber_key" ON "order_bulk_rows"("batchId", "rowNumber");
CREATE INDEX "order_bulk_rows_batchId_groupIndex_idx" ON "order_bulk_rows"("batchId", "groupIndex");
CREATE UNIQUE INDEX "order_bulk_orders_batchId_groupIndex_key" ON "order_bulk_orders"("batchId", "groupIndex");
CREATE INDEX "order_bulk_orders_batchId_status_idx" ON "order_bulk_orders"("batchId", "status");
CREATE INDEX "order_bulk_orders_orderId_idx" ON "order_bulk_orders"("orderId");

ALTER TABLE "order_bulk_rows" ADD CONSTRAINT "order_bulk_rows_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "order_bulk_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "order_bulk_orders" ADD CONSTRAINT "order_bulk_orders_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "order_bulk_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Permission note: no new permission key is introduced. The routes use orders.import, and each order additionally needs the
-- permission of the underlying action (orders.update / orders.edit_pricing / orders.delete / per-status keys).
