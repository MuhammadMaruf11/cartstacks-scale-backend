-- Per-shop order numbering + external order numbers. ADDITIVE ONLY:
--  * no existing order row is modified (storeId stays NULL for historical orders, they keep their numbers),
--  * the global counter order_number_counters (id = 1) is not touched and keeps numbering shop-less orders,
--  * adding a NOT NULL column with a constant default is a metadata-only change in PostgreSQL 11+.
--
-- Rollback (manual, only if ever needed; historical order numbers are unaffected):
--   DROP TABLE "order_number_sequences";
--   ALTER TABLE "orders" DROP COLUMN "storeId", DROP COLUMN "orderNumberSource", DROP COLUMN "externalOrderNumber";
--   DROP TYPE "OrderNumberSource";
-- Dropping the sequences forgets each shop's next value: re-create them above the highest used number first.

CREATE TYPE "OrderNumberSource" AS ENUM ('GENERATED', 'EXTERNAL');

ALTER TABLE "orders" ADD COLUMN "storeId" TEXT;
ALTER TABLE "orders" ADD COLUMN "orderNumberSource" "OrderNumberSource" NOT NULL DEFAULT 'GENERATED';
ALTER TABLE "orders" ADD COLUMN "externalOrderNumber" TEXT;

ALTER TABLE "orders" ADD CONSTRAINT "orders_storeId_fkey"
  FOREIGN KEY ("storeId") REFERENCES "stores"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "orders_storeId_createdAt_idx" ON "orders"("storeId", "createdAt");
CREATE INDEX "orders_externalOrderNumber_idx" ON "orders"("externalOrderNumber");
-- Case-insensitive duplicate check used when a number is typed manually (see orderNumberTaken()).
CREATE INDEX "orders_orderNumber_lower_idx" ON "orders"(lower("orderNumber"));

CREATE TABLE "order_number_sequences" (
    "id" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "storeId" TEXT,
    "prefix" TEXT NOT NULL,
    "separator" TEXT NOT NULL DEFAULT '-',
    "padding" INTEGER NOT NULL DEFAULT 6,
    "nextValue" BIGINT NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "order_number_sequences_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "order_number_sequences_padding_check" CHECK ("padding" BETWEEN 1 AND 12),
    CONSTRAINT "order_number_sequences_next_check" CHECK ("nextValue" >= 1),
    CONSTRAINT "order_number_sequences_prefix_check" CHECK ("prefix" ~ '^[A-Z0-9]{1,12}$')
);
CREATE UNIQUE INDEX "order_number_sequences_scopeKey_key" ON "order_number_sequences"("scopeKey");
CREATE UNIQUE INDEX "order_number_sequences_storeId_key" ON "order_number_sequences"("storeId");
CREATE UNIQUE INDEX "order_number_sequences_prefix_key" ON "order_number_sequences"("prefix");
ALTER TABLE "order_number_sequences" ADD CONSTRAINT "order_number_sequences_storeId_fkey"
  FOREIGN KEY ("storeId") REFERENCES "stores"("id") ON DELETE SET NULL ON UPDATE CASCADE;
