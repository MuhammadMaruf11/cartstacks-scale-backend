-- MINI PHASE 11: additive, non-destructive. Tags what Order.platformFee holds.
-- Constant default => existing rows read 'PLATFORM' without a table rewrite; no data is changed.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "feeKind" VARCHAR(20) NOT NULL DEFAULT 'PLATFORM';
