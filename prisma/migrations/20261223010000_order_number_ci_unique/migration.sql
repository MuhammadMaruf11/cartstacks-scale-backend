-- Database-level, case-insensitive uniqueness of order numbers.
--
-- The application pre-checks duplicates (friendly error) but two concurrent transactions can both pass a
-- pre-check; only a UNIQUE index closes that race. "orders.orderNumber" is already UNIQUE (exact match); this adds
-- uniqueness on lower("orderNumber") so "fb-1" and "FB-1" can never coexist.
--
-- SAFETY: nothing is modified or deleted. The migration first AUDITS existing rows. If case-insensitive
-- duplicates exist it ABORTS (the whole migration is transactional, so no partial change) with a message that
-- lists a few examples, instead of failing obscurely on CREATE UNIQUE INDEX. Run
-- scripts/sql/audit-order-number-duplicates.sql beforehand; the owner resolves duplicates deliberately (see
-- docs/ORDER_NUMBERING.md) - historical numbers are never rewritten automatically.
--
-- Rollback (manual, safe at any time):
--   DROP INDEX "orders_orderNumber_ci_key";
--   CREATE INDEX "orders_orderNumber_lower_idx" ON "orders"(lower("orderNumber"));

DO $$
DECLARE
  dup_groups integer;
  examples   text;
BEGIN
  SELECT count(*), string_agg(n, ', ')
    INTO dup_groups, examples
    FROM (
      SELECT lower("orderNumber") AS n
        FROM orders
       GROUP BY lower("orderNumber")
      HAVING count(*) > 1
       LIMIT 5
    ) d;

  IF dup_groups > 0 THEN
    RAISE EXCEPTION
      'Cannot add case-insensitive unique order numbers: existing orders differ only by letter case (e.g. %). No data was changed. Run scripts/sql/audit-order-number-duplicates.sql, resolve the duplicates, then re-run the migration.',
      examples;
  END IF;
END $$;

CREATE UNIQUE INDEX "orders_orderNumber_ci_key" ON "orders"(lower("orderNumber"));

-- The earlier non-unique helper index is now redundant (the unique index serves the same lookups).
DROP INDEX IF EXISTS "orders_orderNumber_lower_idx";
