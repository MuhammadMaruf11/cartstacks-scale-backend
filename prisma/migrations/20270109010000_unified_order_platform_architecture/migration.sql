-- PHASE 11EE — Unified order architecture. ADDITIVE ONLY: one enum, one table, nullable columns, indexes.
-- No existing column is altered or dropped and no existing row is rewritten (nothing is back-filled; the API derives
-- the identity of older orders). Do NOT run against an existing database without reviewing it first.

CREATE TYPE "OrderPlatformType" AS ENUM ('OWN_STORE', 'MARKETPLACE', 'SOCIAL', 'OTHER');

CREATE TABLE "order_platforms" (
    "id" TEXT NOT NULL,
    "key" VARCHAR(60) NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "type" "OrderPlatformType" NOT NULL DEFAULT 'MARKETPLACE',
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_platforms_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "order_platforms_key_key" ON "order_platforms"("key");

ALTER TABLE "orders" ADD COLUMN "platformId" TEXT;
ALTER TABLE "orders" ADD COLUMN "platformOrderId" VARCHAR(120);
ALTER TABLE "orders" ADD COLUMN "courierName" VARCHAR(60);
ALTER TABLE "orders" ADD COLUMN "courierConsignmentId" VARCHAR(120);
ALTER TABLE "orders" ADD COLUMN "trackingNumber" VARCHAR(120);
ALTER TABLE "orders" ADD COLUMN "trackingUrl" VARCHAR(500);
ALTER TABLE "orders" ADD COLUMN "courierStatus" VARCHAR(60);
ALTER TABLE "orders" ADD COLUMN "courierSyncedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "orders_platformId_platformOrderId_key" ON "orders"("platformId", "platformOrderId");
CREATE INDEX "orders_platformId_idx" ON "orders"("platformId");
CREATE INDEX "orders_trackingNumber_idx" ON "orders"("trackingNumber");

ALTER TABLE "orders" ADD CONSTRAINT "orders_platformId_fkey" FOREIGN KEY ("platformId") REFERENCES "order_platforms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
