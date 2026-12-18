-- ORDER PLATFORM FEE (V1 Phase 1)
--
-- Purely additive and safe on a live database: ONE new NOT NULL column with a
-- constant default on "orders". On PostgreSQL 11+ this is a metadata-only
-- change (no table rewrite, no long lock). Every existing order gets
-- platformFee = 0, so no historical total, invoice or payment amount changes.
-- Existing invoice snapshots are untouched; the app treats a missing
-- platformFee in a snapshot as 0.
--
-- Order.total from now on = subtotal - discountAmount + deliveryCharge + platformFee.
--
-- Rollback (only if no order has been created with a non-zero fee yet,
-- otherwise those orders' totals would no longer reconcile):
--   ALTER TABLE "orders" DROP COLUMN "platformFee";

ALTER TABLE "orders" ADD COLUMN "platformFee" DECIMAL(12,2) NOT NULL DEFAULT 0;
