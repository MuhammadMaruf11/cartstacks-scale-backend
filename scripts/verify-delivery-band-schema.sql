-- READ-ONLY schema check for the delivery band tariff and the order platform fee.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify-delivery-band-schema.sql
-- Expected (prisma/schema.prisma): the 3 band columns numeric(12,2) NULLABLE, useWeightBands boolean NOT NULL
-- default false, orders.platformFee numeric(12,2) NOT NULL default 0. Prints one row per check; the last
-- query returns the failing checks (zero rows = all good). Changes nothing.
WITH expected(tbl, col, dtype, prec, scl, nullable) AS (
  VALUES
    ('delivery_charges','useWeightBands','boolean',NULL::int,NULL::int,'NO'),
    ('delivery_charges','bandFirstCharge','numeric',12,2,'YES'),
    ('delivery_charges','bandSecondCharge','numeric',12,2,'YES'),
    ('delivery_charges','bandExtraCharge','numeric',12,2,'YES'),
    ('orders','platformFee','numeric',12,2,'NO')
), actual AS (
  SELECT table_name tbl, column_name col, data_type dtype, numeric_precision prec, numeric_scale scl, is_nullable nullable
  FROM information_schema.columns WHERE table_schema = current_schema()
)
SELECT e.tbl, e.col,
       a.dtype AS actual_type, a.prec AS actual_precision, a.scl AS actual_scale, a.nullable AS actual_nullable,
       CASE WHEN a.col IS NULL THEN 'MISSING'
            WHEN a.dtype IS NOT DISTINCT FROM e.dtype AND a.prec IS NOT DISTINCT FROM e.prec
             AND a.scl IS NOT DISTINCT FROM e.scl AND a.nullable = e.nullable THEN 'OK' ELSE 'MISMATCH' END AS result
FROM expected e LEFT JOIN actual a ON a.tbl = e.tbl AND a.col = e.col
ORDER BY e.tbl, e.col;
