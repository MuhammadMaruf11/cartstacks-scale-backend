-- PHASE 11CA: ORDER DATA FOUNDATION.
-- Strictly additive: one enum, nullable columns on "orders" / "order_items" (no default, no NOT NULL, so PostgreSQL
-- adds them as a catalog-only change without rewriting or locking the tables for long), one new table, indexes.
-- No existing column, row, constraint or index is altered or removed, and nothing is back-filled.

-- CreateEnum
CREATE TYPE "OrderCreationChannel" AS ENUM ('WEBSITE', 'ADMIN', 'CSV_IMPORT', 'THIRD_PARTY');

-- AlterTable
ALTER TABLE "orders"
  ADD COLUMN "creationChannel" "OrderCreationChannel",
  ADD COLUMN "paymentMethodSnapshot" VARCHAR(40),
  ADD COLUMN "shippingAddressSnapshot" JSONB,
  ADD COLUMN "deliveryEstimateSnapshot" VARCHAR(120),
  ADD COLUMN "deliveryWeightKgSnapshot" DECIMAL(10,3),
  ADD COLUMN "couponCodeSnapshot" VARCHAR(64),
  ADD COLUMN "couponDiscountType" "DiscountType",
  ADD COLUMN "couponDiscountValue" DECIMAL(12,2);

-- AlterTable
ALTER TABLE "order_items"
  ADD COLUMN "listPriceSnapshot" DECIMAL(12,2),
  ADD COLUMN "discountAmountSnapshot" DECIMAL(12,2),
  ADD COLUMN "purchasePriceSnapshot" DECIMAL(12,2),
  ADD COLUMN "variationLabelSnapshot" VARCHAR(255),
  ADD COLUMN "imageSnapshot" TEXT,
  ADD COLUMN "weightSnapshot" DOUBLE PRECISION,
  ADD COLUMN "campaignNameSnapshot" VARCHAR(255);

-- CreateTable
CREATE TABLE "order_events" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderNumberSnapshot" VARCHAR(60),
    "type" VARCHAR(40) NOT NULL,
    "fromStatus" "OrderStatus",
    "toStatus" "OrderStatus",
    "fromPaymentStatus" "PaymentStatus",
    "toPaymentStatus" "PaymentStatus",
    "actorType" VARCHAR(20) NOT NULL,
    "actorId" TEXT,
    "channel" "OrderCreationChannel",
    "note" VARCHAR(500),
    "metadata" JSONB,
    "dedupeKey" VARCHAR(120),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "orders_creationChannel_idx" ON "orders"("creationChannel");
CREATE UNIQUE INDEX "order_events_dedupeKey_key" ON "order_events"("dedupeKey");
CREATE INDEX "order_events_orderId_createdAt_idx" ON "order_events"("orderId", "createdAt");
CREATE INDEX "order_events_type_createdAt_idx" ON "order_events"("type", "createdAt");
CREATE INDEX "order_events_actorId_idx" ON "order_events"("actorId");

-- AddForeignKey (actor only; orderId is intentionally NOT a foreign key so history survives order deletion)
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
