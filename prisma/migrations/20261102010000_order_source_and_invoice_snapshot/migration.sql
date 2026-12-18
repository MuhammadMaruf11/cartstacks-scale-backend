-- ORDER SOURCE TRACKING + INVOICE SNAPSHOT
--
-- Purely additive and safe on a live database:
--  * a new enum type,
--  * NEW NULLABLE columns on "orders" and "invoices" (metadata-only, no
--    table rewrite, no default),
--  * one new index.
-- No existing column, row, constraint, invoice number or total is touched.
-- Existing orders keep "sourcePlatform" = NULL (origin unknown) on purpose —
-- they are NOT labelled Bikubuy, because that cannot be proven from the data.
-- Existing invoices keep "snapshot" = NULL and continue to render from the
-- live order exactly as before.
--
-- Rollback (only if nothing depends on it yet):
--   DROP INDEX "orders_sourcePlatform_idx";
--   ALTER TABLE "orders" DROP COLUMN "sourcePlatform", DROP COLUMN "sourceName", DROP COLUMN "sourceUrl";
--   ALTER TABLE "invoices" DROP COLUMN "snapshot";
--   DROP TYPE "OrderSource";

CREATE TYPE "OrderSource" AS ENUM ('BIKUBUY', 'FACEBOOK', 'INSTAGRAM', 'WHATSAPP', 'TIKTOK', 'WEBSITE', 'OTHER');

ALTER TABLE "orders"
  ADD COLUMN "sourcePlatform" "OrderSource",
  ADD COLUMN "sourceName" TEXT,
  ADD COLUMN "sourceUrl" TEXT;

CREATE INDEX "orders_sourcePlatform_idx" ON "orders"("sourcePlatform");

ALTER TABLE "invoices" ADD COLUMN "snapshot" JSONB;
