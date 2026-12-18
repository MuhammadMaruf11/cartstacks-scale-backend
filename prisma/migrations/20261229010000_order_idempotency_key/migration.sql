-- Checkout idempotency: one client-generated key per checkout attempt, stored ON the order row.
--
-- WHY A COLUMN ON "orders": the unique index is evaluated inside the same transaction that creates the order and
-- deducts stock, so "key recorded" and "order committed" can never disagree (a rolled-back order leaves no key
-- behind; two concurrent requests with one key cannot both commit). No separate idempotency table to keep in sync.
--
-- ADDITIVE ONLY: one nullable column + one unique index. PostgreSQL allows any number of NULLs in a unique index,
-- so every existing order (and every order created without a key) is unaffected. No data is read or rewritten.
-- Safe to apply while the application is running (the index build on "orders" is brief; use
-- CREATE UNIQUE INDEX CONCURRENTLY manually instead if the table is very large and writes must never wait).
--
-- Rollback (manual, safe at any time; the application simply stops finding keys):
--   DROP INDEX "orders_idempotencyKey_key";
--   ALTER TABLE "orders" DROP COLUMN "idempotencyKey";

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "orders_idempotencyKey_key" ON "orders"("idempotencyKey");
