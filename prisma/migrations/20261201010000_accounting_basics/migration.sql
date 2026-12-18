-- ACCOUNTING BASICS (Phase 3) — additive only.
--
--  * payments: 5 NEW NULLABLE columns (who / why / where / retry key / platform-fee
--    portion of a refund). No existing row is modified; old rows keep NULL.
--  * payments: unique index on the nullable idempotencyKey (many NULLs allowed).
--  * payments: index (createdAt, status) for date-range money reports.
--  * expenses: new table + ExpenseStatus enum.
--  * delivery_charges: GUARDED type correction — only runs if a band column was
--    created as DOUBLE PRECISION by an earlier hand-made migration
--    (20261027180000_add_delivery_weight_bands); a no-op on every healthy database.
--
-- Nothing is dropped, rewritten or reset. Rollback (only before any accounting data
-- exists; it deletes expenses and the new payment metadata):
--   DROP TABLE "expenses"; DROP TYPE "ExpenseStatus";
--   DROP INDEX "payments_createdAt_status_idx";
--   DROP INDEX "payments_idempotencyKey_key";
--   ALTER TABLE "payments" DROP COLUMN "recordedById", DROP COLUMN "source", DROP COLUMN "reason",
--     DROP COLUMN "idempotencyKey", DROP COLUMN "platformFeeAmount";

-- CreateEnum
CREATE TYPE "ExpenseStatus" AS ENUM ('ACTIVE', 'VOIDED');

-- AlterTable
ALTER TABLE "payments"
  ADD COLUMN "recordedById" TEXT,
  ADD COLUMN "source" VARCHAR(30),
  ADD COLUMN "reason" VARCHAR(500),
  ADD COLUMN "idempotencyKey" VARCHAR(100),
  ADD COLUMN "platformFeeAmount" DECIMAL(12,2);

-- CreateIndex
CREATE UNIQUE INDEX "payments_idempotencyKey_key" ON "payments"("idempotencyKey");
CREATE INDEX "payments_createdAt_status_idx" ON "payments"("createdAt", "status");

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_recordedById_fkey"
  FOREIGN KEY ("recordedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "expenses" (
  "id" TEXT NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "expenseDate" DATE NOT NULL,
  "category" VARCHAR(40) NOT NULL,
  "method" VARCHAR(20) NOT NULL,
  "description" VARCHAR(500) NOT NULL,
  "reference" VARCHAR(100),
  "status" "ExpenseStatus" NOT NULL DEFAULT 'ACTIVE',
  "version" INTEGER NOT NULL DEFAULT 1,
  "idempotencyKey" VARCHAR(100),
  "createdById" TEXT,
  "voidedAt" TIMESTAMP(3),
  "voidedById" TEXT,
  "voidReason" VARCHAR(500),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "expenses_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "expenses_amount_positive" CHECK ("amount" > 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "expenses_idempotencyKey_key" ON "expenses"("idempotencyKey");
CREATE INDEX "expenses_expenseDate_status_idx" ON "expenses"("expenseDate", "status");
CREATE INDEX "expenses_category_idx" ON "expenses"("category");

-- AddForeignKey
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_createdById_fkey"
  FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_voidedById_fkey"
  FOREIGN KEY ("voidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Guarded correction of band columns created as DOUBLE PRECISION (see header).
DO $$
DECLARE col text;
BEGIN
  FOREACH col IN ARRAY ARRAY['bandFirstCharge','bandSecondCharge','bandExtraCharge'] LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'delivery_charges'
        AND column_name = col AND data_type = 'double precision'
    ) THEN
      EXECUTE format('ALTER TABLE "delivery_charges" ALTER COLUMN %I TYPE DECIMAL(12,2) USING ROUND(%I::numeric, 2)', col, col);
    END IF;
  END LOOP;
END $$;
