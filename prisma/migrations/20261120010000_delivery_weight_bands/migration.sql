-- DELIVERY WEIGHT-BAND TARIFF (Phase 2)
--
-- Purely additive and safe on a live database: four NEW columns on
-- "delivery_charges". One NOT NULL BOOLEAN with a constant default (false) and
-- three NULLABLE decimals with no default (metadata-only on PostgreSQL 11+, no
-- table rewrite). No existing column or row is modified, and NO tariff amount is
-- invented: every existing zone keeps useWeightBands = false and therefore keeps
-- its current charge / baseWeight / additionalWeightUnit / additionalCharge
-- behaviour exactly. Bands only take effect when an admin enables them on a zone
-- and enters all three rates.
--
-- Rollback (only if no zone relies on bands yet, otherwise those zones would
-- silently fall back to their stored base charge):
--   ALTER TABLE "delivery_charges"
--     DROP COLUMN "useWeightBands", DROP COLUMN "bandFirstCharge",
--     DROP COLUMN "bandSecondCharge", DROP COLUMN "bandExtraCharge";

ALTER TABLE "delivery_charges"
  ADD COLUMN IF NOT EXISTS "useWeightBands" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "bandFirstCharge" DECIMAL(12,2),
  ADD COLUMN IF NOT EXISTS "bandSecondCharge" DECIMAL(12,2),
  ADD COLUMN IF NOT EXISTS "bandExtraCharge" DECIMAL(12,2);