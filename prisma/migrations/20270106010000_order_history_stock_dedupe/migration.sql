-- PHASE 11CB: ORDER HISTORY AND SAFE STOCK FOUNDATION.
-- Strictly additive: one nullable column and two indexes on "stock_ledgers". No existing column, row, constraint or
-- index is altered or removed and nothing is back-filled (existing ledger rows keep "dedupeKey" = NULL; PostgreSQL
-- allows any number of NULLs in a unique index, so legacy and manual rows are unaffected).
-- The order_events table itself was created by 20270105010000_order_data_foundation.

-- AlterTable
ALTER TABLE "stock_ledgers" ADD COLUMN "dedupeKey" VARCHAR(80);

-- CreateIndex (replay guard: one stock movement per logical operation and inventory row)
CREATE UNIQUE INDEX "stock_ledgers_dedupeKey_key" ON "stock_ledgers"("dedupeKey");

-- CreateIndex (per-order stock history lookups)
CREATE INDEX "stock_ledgers_refOrderId_idx" ON "stock_ledgers"("refOrderId");
