-- All new/nullable columns with safe defaults — no existing coupon or
-- delivery_charges row is affected in meaning. discountScope defaults to
-- 'PRODUCT', which is exactly what every existing coupon already behaves
-- as, and isDhaka defaults to false on every existing zone until an admin
-- explicitly marks one.
CREATE TYPE "CouponDiscountScope" AS ENUM ('PRODUCT', 'DELIVERY');

ALTER TABLE "delivery_charges" ADD COLUMN "isDhaka" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "coupons" ADD COLUMN "discountScope" "CouponDiscountScope" NOT NULL DEFAULT 'PRODUCT';
ALTER TABLE "coupons" ADD COLUMN "phoneNumber" TEXT;
ALTER TABLE "coupons" ADD COLUMN "sourceOrderId" TEXT;
ALTER TABLE "coupons" ADD COLUMN "outsideZoneDiscountValue" DECIMAL(12,2);

CREATE UNIQUE INDEX "coupons_sourceOrderId_key" ON "coupons"("sourceOrderId");
CREATE INDEX "coupons_phoneNumber_idx" ON "coupons"("phoneNumber");

ALTER TABLE "coupons" ADD CONSTRAINT "coupons_sourceOrderId_fkey" FOREIGN KEY ("sourceOrderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;
