-- P6: additive, backward-compatible indexes. No data is read, rewritten or dropped.
-- IF NOT EXISTS keeps the migration re-runnable.
-- NOTE: CREATE INDEX takes a short write lock on "orders". On a large, busy
-- table apply during a quiet period (or create these CONCURRENTLY by hand
-- first, then run `prisma migrate resolve --applied 20261110010000_p6_order_indexes`).
CREATE INDEX IF NOT EXISTS "orders_customerId_createdAt_idx" ON "orders"("customerId", "createdAt");
CREATE INDEX IF NOT EXISTS "orders_paymentStatus_idx" ON "orders"("paymentStatus");
