-- PHASE 11EH — Order offloading. ADDITIVE ONLY: two nullable columns on "orders" (existing rows keep NULL = live order),
-- five enums, three new tables, and two permission rows. No existing row is modified or deleted.

ALTER TABLE "orders" ADD COLUMN "offloadedAt" TIMESTAMP(3);
ALTER TABLE "orders" ADD COLUMN "offloadPackageId" TEXT;
CREATE INDEX "orders_offloadedAt_idx" ON "orders"("offloadedAt");

CREATE TYPE "OrderOffloadPackageStatus" AS ENUM ('BUILDING', 'FAILED', 'EXPORTED', 'PARTIALLY_OFFLOADED', 'OFFLOADED', 'PARTIALLY_RESTORED', 'RESTORED');
CREATE TYPE "OrderOffloadEntryStatus" AS ENUM ('PACKAGED', 'OFFLOADED', 'RESTORED', 'SKIPPED');
CREATE TYPE "OrderOffloadTrigger" AS ENUM ('MANUAL', 'AUTO');
CREATE TYPE "OrderOffloadRunKind" AS ENUM ('EXPORT', 'OFFLOAD', 'RESTORE', 'AUTO');
CREATE TYPE "OrderOffloadRunStatus" AS ENUM ('SUCCESS', 'PARTIAL', 'FAILED', 'NOOP');

CREATE TABLE "order_offload_packages" (
    "id" TEXT NOT NULL,
    "code" VARCHAR(24) NOT NULL,
    "status" "OrderOffloadPackageStatus" NOT NULL DEFAULT 'BUILDING',
    "trigger" "OrderOffloadTrigger" NOT NULL,
    "storageKey" VARCHAR(120),
    "sizeBytes" BIGINT,
    "sha256" VARCHAR(64),
    "orderCount" INTEGER NOT NULL DEFAULT 0,
    "itemCount" INTEGER NOT NULL DEFAULT 0,
    "paymentCount" INTEGER NOT NULL DEFAULT 0,
    "eventCount" INTEGER NOT NULL DEFAULT 0,
    "dateFrom" TIMESTAMP(3),
    "dateTo" TIMESTAMP(3),
    "createdById" TEXT,
    "error" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "verifiedAt" TIMESTAMP(3),
    "offloadedAt" TIMESTAMP(3),

    CONSTRAINT "order_offload_packages_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "order_offload_entries" (
    "id" TEXT NOT NULL,
    "packageId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderNumber" VARCHAR(120) NOT NULL,
    "status" "OrderOffloadEntryStatus" NOT NULL DEFAULT 'PACKAGED',
    "coreSha256" VARCHAR(64) NOT NULL,
    "itemCount" INTEGER NOT NULL DEFAULT 0,
    "total" DECIMAL(12,2) NOT NULL,
    "orderStatus" VARCHAR(30) NOT NULL,
    "platformKey" VARCHAR(60),
    "orderCreatedAt" TIMESTAMP(3) NOT NULL,
    "offloadedAt" TIMESTAMP(3),
    "restoredAt" TIMESTAMP(3),
    "restoredById" TEXT,
    "note" VARCHAR(1000),

    CONSTRAINT "order_offload_entries_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "order_offload_runs" (
    "id" TEXT NOT NULL,
    "kind" "OrderOffloadRunKind" NOT NULL,
    "trigger" "OrderOffloadTrigger" NOT NULL,
    "actorId" TEXT,
    "packageId" TEXT,
    "status" "OrderOffloadRunStatus" NOT NULL,
    "requested" INTEGER NOT NULL DEFAULT 0,
    "succeeded" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "result" JSONB,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_offload_runs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "order_offload_packages_code_key" ON "order_offload_packages"("code");
CREATE INDEX "order_offload_packages_status_createdAt_idx" ON "order_offload_packages"("status", "createdAt");
CREATE INDEX "order_offload_packages_createdAt_idx" ON "order_offload_packages"("createdAt");
CREATE UNIQUE INDEX "order_offload_entries_packageId_orderId_key" ON "order_offload_entries"("packageId", "orderId");
CREATE INDEX "order_offload_entries_orderId_idx" ON "order_offload_entries"("orderId");
CREATE INDEX "order_offload_entries_orderNumber_idx" ON "order_offload_entries"("orderNumber");
CREATE INDEX "order_offload_entries_packageId_status_idx" ON "order_offload_entries"("packageId", "status");
CREATE INDEX "order_offload_runs_finishedAt_idx" ON "order_offload_runs"("finishedAt");
CREATE INDEX "order_offload_runs_packageId_idx" ON "order_offload_runs"("packageId");

ALTER TABLE "order_offload_entries" ADD CONSTRAINT "order_offload_entries_packageId_fkey" FOREIGN KEY ("packageId") REFERENCES "order_offload_packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Permission rows (idempotent; no role assignment is changed: Super Admin sees them, nobody else gets them automatically).
INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'orders.offload', 'Orders', 'orders', 'offload', 'Export, offload and download order packages, verify them, and change offloading settings. Packages contain customer data. Sensitive: not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'orders.offload_restore', 'Orders', 'orders', 'offload_restore', 'Restore offloaded orders from a package (full or per order). Sensitive: not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
