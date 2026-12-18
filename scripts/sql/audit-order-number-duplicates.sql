-- READ-ONLY audit. Run BEFORE deploying migration 20261223010000_order_number_ci_unique:
--   psql "$DATABASE_URL" -f scripts/sql/audit-order-number-duplicates.sql
-- Lists order numbers that differ only by letter case (e.g. "fb-1" and "FB-1"). Zero rows = safe to deploy.
-- Nothing is modified. If rows appear, see docs/ORDER_NUMBERING.md ("Resolving historical duplicates").
SELECT lower("orderNumber") AS normalized,
       count(*)             AS orders,
       array_agg("orderNumber" ORDER BY "createdAt") AS order_numbers,
       array_agg(id ORDER BY "createdAt")            AS order_ids
FROM orders
GROUP BY lower("orderNumber")
HAVING count(*) > 1
ORDER BY normalized;
