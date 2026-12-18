-- Delivery estimates per zone — additive, nullable columns (no existing data is changed
-- apart from the editable starting values below).
ALTER TABLE "delivery_charges" ADD COLUMN "minDeliveryDays" INTEGER;
ALTER TABLE "delivery_charges" ADD COLUMN "maxDeliveryDays" INTEGER;

-- Starting values so existing zones show a sensible estimate immediately; the admin can
-- change or clear them at any time from Delivery Charges. Only rows without a value are set.
UPDATE "delivery_charges" SET "minDeliveryDays" = 1, "maxDeliveryDays" = 3
 WHERE "isDhaka" = true AND "minDeliveryDays" IS NULL AND "maxDeliveryDays" IS NULL;
UPDATE "delivery_charges" SET "minDeliveryDays" = 4, "maxDeliveryDays" = 7
 WHERE "isDhaka" = false AND "minDeliveryDays" IS NULL AND "maxDeliveryDays" IS NULL;

ALTER TABLE "delivery_charges" ADD CONSTRAINT "delivery_charges_delivery_days_check"
  CHECK (("minDeliveryDays" IS NULL AND "maxDeliveryDays" IS NULL)
      OR ("minDeliveryDays" IS NOT NULL AND "maxDeliveryDays" IS NOT NULL
          AND "minDeliveryDays" >= 0 AND "maxDeliveryDays" >= "minDeliveryDays" AND "maxDeliveryDays" <= 365));
