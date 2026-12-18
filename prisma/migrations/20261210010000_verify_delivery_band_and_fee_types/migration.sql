-- VERIFY / CORRECT DELIVERY-BAND AND PLATFORM-FEE COLUMN TYPES (Serial 01) — forward-only.
--
-- Why this exists
--   `20261027180000_add_delivery_weight_bands` (a hand-made migration that is NOT part of
--   the generated history) creates "bandFirstCharge", "bandSecondCharge" and
--   "bandExtraCharge" as DOUBLE PRECISION. The Prisma schema says Decimal(12,2). Because
--   that migration sorts BEFORE `20261120010000_delivery_weight_bands`, and the latter uses
--   ADD COLUMN IF NOT EXISTS, the correct DECIMAL(12,2) definition is silently skipped on
--   any database that ran the hand-made file first. `20261201010000_accounting_basics`
--   contains a guarded repair for that, but a repair buried in an accounting migration is
--   easy to miss and does not cover the other states below. This migration is the single,
--   explicit place that makes the final column definitions match prisma/schema.prisma.
--
-- What it does (each column is inspected; nothing is assumed)
--   * column missing                     -> created with the schema type
--   * DOUBLE PRECISION / REAL            -> converted to the schema type, values rounded
--                                           to 2 decimals (money; float noise removed)
--   * already the schema type            -> left untouched (no table rewrite)
--   * ANY OTHER type or precision        -> the migration STOPS with an error that names
--                                           the column. It never skips silently and never
--                                           guesses. A human must inspect the data.
--   * After the changes the final definitions are re-read and re-checked; a mismatch
--     aborts the whole migration (it runs in one transaction).
--
-- What it does NOT do
--   * It never reads or writes "_prisma_migrations".
--   * It never drops a column, deletes a row, or resets anything.
--   * It does not invent tariff amounts: existing values are only rounded to 2 decimals.
--
-- Locking: ALTER ... TYPE on a column that is not yet DECIMAL(12,2) rewrites the small
-- "delivery_charges" table (one row per delivery zone) under ACCESS EXCLUSIVE lock for
-- milliseconds. "orders" is only rewritten if "platformFee" is not already DECIMAL(12,2),
-- which is NOT expected on any database created through this migration history.
--
-- Rollback: there is no honest rollback. Converting DOUBLE PRECISION -> DECIMAL(12,2)
-- rounds values; converting back would not restore the original float noise. Restore from
-- the backup taken before deployment if you must undo it.

DO $$
DECLARE
  col        text;
  dtype      text;
  prec       int;
  scl        int;
  nullable   text;
  dflt       text;
BEGIN
  ---------------------------------------------------------------- delivery_charges
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_name = 'delivery_charges'
  ) THEN
    RAISE EXCEPTION 'delivery_charges table not found in schema %', current_schema();
  END IF;

  -- useWeightBands BOOLEAN NOT NULL DEFAULT false
  SELECT data_type INTO dtype FROM information_schema.columns
   WHERE table_schema = current_schema() AND table_name = 'delivery_charges' AND column_name = 'useWeightBands';
  IF dtype IS NULL THEN
    ALTER TABLE "delivery_charges" ADD COLUMN "useWeightBands" BOOLEAN NOT NULL DEFAULT false;
  ELSIF dtype <> 'boolean' THEN
    RAISE EXCEPTION 'delivery_charges.useWeightBands has unexpected type % (expected boolean); inspect manually', dtype;
  END IF;

  FOREACH col IN ARRAY ARRAY['bandFirstCharge','bandSecondCharge','bandExtraCharge'] LOOP
    SELECT data_type, numeric_precision, numeric_scale
      INTO dtype, prec, scl
      FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'delivery_charges' AND column_name = col;

    IF dtype IS NULL THEN
      EXECUTE format('ALTER TABLE "delivery_charges" ADD COLUMN %I DECIMAL(12,2)', col);
    ELSIF dtype IN ('double precision', 'real') THEN
      EXECUTE format(
        'ALTER TABLE "delivery_charges" ALTER COLUMN %I TYPE DECIMAL(12,2) USING ROUND(%I::numeric, 2)',
        col, col);
    ELSIF dtype = 'numeric' AND prec = 12 AND scl = 2 THEN
      NULL; -- already correct
    ELSE
      RAISE EXCEPTION 'delivery_charges.% has unexpected type % (precision %, scale %); expected numeric(12,2) or double precision. Inspect the data manually before continuing.',
        col, dtype, prec, scl;
    END IF;
  END LOOP;

  ---------------------------------------------------------------- orders.platformFee
  SELECT data_type, numeric_precision, numeric_scale, is_nullable, column_default
    INTO dtype, prec, scl, nullable, dflt
    FROM information_schema.columns
   WHERE table_schema = current_schema() AND table_name = 'orders' AND column_name = 'platformFee';

  IF dtype IS NULL THEN
    RAISE EXCEPTION 'orders.platformFee is missing. 20261115010000_order_platform_fee should have created it; resolve the migration history first (see BIKUBUY_MIGRATION_RECOVERY.md).';
  ELSIF dtype IN ('double precision', 'real') THEN
    EXECUTE 'ALTER TABLE "orders" ALTER COLUMN "platformFee" TYPE DECIMAL(12,2) USING ROUND(COALESCE("platformFee", 0)::numeric, 2)';
    EXECUTE 'ALTER TABLE "orders" ALTER COLUMN "platformFee" SET DEFAULT 0';
    EXECUTE 'ALTER TABLE "orders" ALTER COLUMN "platformFee" SET NOT NULL';
  ELSIF dtype = 'numeric' AND prec = 12 AND scl = 2 THEN
    NULL; -- already correct
  ELSE
    RAISE EXCEPTION 'orders.platformFee has unexpected type % (precision %, scale %); expected numeric(12,2). Inspect manually.', dtype, prec, scl;
  END IF;

  ---------------------------------------------------------------- final re-check
  IF (SELECT count(*) FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'delivery_charges'
         AND column_name IN ('bandFirstCharge','bandSecondCharge','bandExtraCharge')
         AND data_type = 'numeric' AND numeric_precision = 12 AND numeric_scale = 2) <> 3 THEN
    RAISE EXCEPTION 'delivery band columns are not all numeric(12,2) after correction';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'orders' AND column_name = 'platformFee'
       AND data_type = 'numeric' AND numeric_precision = 12 AND numeric_scale = 2 AND is_nullable = 'NO'
  ) THEN
    RAISE EXCEPTION 'orders.platformFee is not numeric(12,2) NOT NULL after correction';
  END IF;
END $$;
