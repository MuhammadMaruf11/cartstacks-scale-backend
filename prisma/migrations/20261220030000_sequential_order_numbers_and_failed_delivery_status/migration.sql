-- Sequential, configurable public order numbers + failed-delivery receipt status. Additive.
-- Existing orders keep their order numbers untouched.

CREATE TABLE "order_number_counters" (
    "id" INTEGER NOT NULL,
    "nextValue" BIGINT NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "order_number_counters_pkey" PRIMARY KEY ("id")
);
INSERT INTO "order_number_counters" ("id", "nextValue") VALUES (1, 1) ON CONFLICT ("id") DO NOTHING;

CREATE TYPE "FailedDeliveryStatus" AS ENUM ('PENDING', 'RECEIVED');
ALTER TABLE "orders" ADD COLUMN "failedDeliveryStatus" "FailedDeliveryStatus";
ALTER TABLE "orders" ADD COLUMN "failedDeliveryUpdatedAt" TIMESTAMP(3);
-- Orders ALREADY in FAILED_DELIVERY are awaiting the parcel: start them as PENDING.
UPDATE "orders" SET "failedDeliveryStatus" = 'PENDING', "failedDeliveryUpdatedAt" = CURRENT_TIMESTAMP
 WHERE "status" = 'FAILED_DELIVERY' AND "failedDeliveryStatus" IS NULL;
CREATE INDEX "orders_failedDeliveryStatus_idx" ON "orders"("failedDeliveryStatus");
