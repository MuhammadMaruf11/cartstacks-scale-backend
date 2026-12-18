-- Add FAILED_DELIVERY to OrderStatus (recreate-and-swap pattern, matching
-- 20260831010000_expand_order_status_and_attributes — safe to run inside a
-- transaction, unlike a bare ALTER TYPE ... ADD VALUE which Postgres does
-- not allow inside one). PaymentStatus is untouched — Failed Delivery is a
-- delivery-outcome concept, not a payment-outcome one.
CREATE TYPE "OrderStatus_new" AS ENUM ('PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY');

ALTER TABLE "orders" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "orders" ALTER COLUMN "status" TYPE "OrderStatus_new" USING ("status"::text::"OrderStatus_new");
ALTER TABLE "orders" ALTER COLUMN "status" SET DEFAULT 'PENDING';

DROP TYPE "OrderStatus";
ALTER TYPE "OrderStatus_new" RENAME TO "OrderStatus";
