-- MINI PHASE 12: structured Bangladesh address on the customer profile.
-- Additive and backward-compatible: three nullable columns, no defaults, no back-fill, no data rewritten.
-- Existing rows (and the free-text "address" column) are untouched; old application versions ignore the new columns.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "addressDivisionId" VARCHAR(120);
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "addressDistrictId" VARCHAR(120);
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "addressThanaId" VARCHAR(120);
