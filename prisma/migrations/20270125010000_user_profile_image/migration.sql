-- MINI PHASE 00E1: customer profile image. ADDITIVE ONLY: one new nullable column on "users".
-- No existing column, row, index or migration is touched; every existing user keeps image = NULL.
-- Safe to apply while the application is running (nullable column without default = catalog-only change).
-- Rollback (manual, loses only the stored image URLs):
--   ALTER TABLE "users" DROP COLUMN "image";

ALTER TABLE "users" ADD COLUMN "image" TEXT;
