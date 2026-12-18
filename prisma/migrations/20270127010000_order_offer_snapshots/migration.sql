-- Persist the winning offer identity with each order line so later offer edits
-- cannot rewrite the historical price explanation shown on an order.
ALTER TABLE "order_items"
  ADD COLUMN "promotionTypeSnapshot" VARCHAR(20),
  ADD COLUMN "promotionNameSnapshot" VARCHAR(255),
  ADD COLUMN "promotionBasePriceSnapshot" DECIMAL(12,2),
  ADD COLUMN "promotionDiscountAmountSnapshot" DECIMAL(12,2);
