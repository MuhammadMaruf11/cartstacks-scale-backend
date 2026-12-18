-- Preserve manually configured COD fees while an order uses a non-COD payment method.
ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "codFeeSnapshot" DECIMAL(12,2),
  ADD COLUMN IF NOT EXISTS "codFeeManual" BOOLEAN NOT NULL DEFAULT false;

UPDATE "orders"
SET "codFeeSnapshot" = "platformFee"
WHERE "feeKind" = 'COD' AND "codFeeSnapshot" IS NULL;
