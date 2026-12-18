-- Mini Phase 05 - PostgreSQL check of the customer identity rules (real database, real migrations).
--   createdb bk_test && for m in prisma/migrations/*/migration.sql; do psql -v ON_ERROR_STOP=1 -q -d bk_test -f $m; done
--   psql -v ON_ERROR_STOP=1 -d bk_test -f scripts/test-customer-order-history.sql
-- Runs inside ONE transaction that is ROLLED BACK: it leaves no data behind. Any failed expectation raises an exception.
\set ON_ERROR_STOP on
BEGIN;
\o /dev/null

-- ---- 1. canonical phone key (must equal orderPhoneKey() in customer-phone-key.ts; the node test checks the same table) ----
CREATE FUNCTION pg_temp.expect_key(raw text, want text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF order_phone_key(raw) IS DISTINCT FROM want THEN
    RAISE EXCEPTION 'order_phone_key(%) = % , expected %', raw, order_phone_key(raw), want;
  END IF;
END $$;
SELECT pg_temp.expect_key('01712345678',        '8801712345678');
SELECT pg_temp.expect_key('+8801712345678',     '8801712345678');
SELECT pg_temp.expect_key('8801712345678',      '8801712345678');
SELECT pg_temp.expect_key('017-1234 5678',      '8801712345678');
SELECT pg_temp.expect_key('+880 1712-345678',   '8801712345678');
SELECT pg_temp.expect_key('008801712345678',    '8801712345678');
SELECT pg_temp.expect_key('+880 01712345678',   '8801712345678');
SELECT pg_temp.expect_key('(017) 12345678',     '8801712345678');
SELECT pg_temp.expect_key('01611111111',        '8801611111111');
SELECT pg_temp.expect_key('+1 (415) 555-2671',  '14155552671');
SELECT pg_temp.expect_key('14155552671',        '14155552671');
SELECT pg_temp.expect_key('+44 7700 900123',    '447700900123');
SELECT pg_temp.expect_key('12345',              NULL);   -- too short: never an identity
SELECT pg_temp.expect_key('',                   NULL);
SELECT pg_temp.expect_key(NULL,                 NULL);
SELECT pg_temp.expect_key('call me',            NULL);
SELECT pg_temp.expect_key('01012345678',        '01012345678'); -- 010 is not a BD mobile prefix: kept as typed, never rewritten

-- ---- 2. test data: two different customers with the SAME NAME, one customer using several phone formats / a second number ----
INSERT INTO users (id, name, email, "passwordHash", "updatedAt") VALUES
  ('u_rahim', 'Rahim Uddin', 'rahim@test.local', 'x', now());

CREATE FUNCTION pg_temp.o(num text, name text, phone text, cid text, st "OrderStatus", pay "PaymentStatus", del timestamptz DEFAULT NULL, off timestamptz DEFAULT NULL)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO orders (id, "orderNumber", "customerName", "customerPhone", "customerId", "shippingAddress", subtotal, total, status, "paymentStatus", "deletedAt", "offloadedAt", "createdAt", "updatedAt")
  VALUES ('id_' || num, num, name, phone, cid, 'addr', 100, 100, st, pay, del, off, now() - (substr(num, 2)::int || ' hours')::interval, now());
$$;
-- Rahim: account u_rahim, many phone spellings, one different phone on the account
SELECT pg_temp.o('R1', 'Rahim Uddin', '01712345678',     'u_rahim', 'COMPLETED',       'PAID');
SELECT pg_temp.o('R2', 'Rahim Uddin', '+8801712345678',  'u_rahim', 'COMPLETED',       'PAID');
SELECT pg_temp.o('R3', 'R. Uddin',    '017-1234 5678',   NULL,      'FAILED_DELIVERY', 'UNPAID');   -- guest, same phone, other spelling of the NAME
SELECT pg_temp.o('R4', 'Rahim Uddin', '01899999999',     'u_rahim', 'CANCELLED',       'UNPAID');   -- same account, DIFFERENT phone
SELECT pg_temp.o('R5', 'Rahim Uddin', '8801712345678',   NULL,      'PENDING',         'UNPAID', now());          -- soft-deleted: hidden
SELECT pg_temp.o('R6', 'Rahim Uddin', '01712345678',     NULL,      'PENDING',         'UNPAID', NULL, now());    -- offloaded: hidden
SELECT pg_temp.o('R7', 'Rahim',       '008801712345678', NULL,      'SHIPPED',         'UNPAID');
SELECT pg_temp.o('R8', 'Rahim Uddin', '+880 01712345678',NULL,      'PENDING',         'UNPAID');   -- 880 + stray trunk 0
-- Another person with the SAME NAME and a different phone: must never mix with Rahim
SELECT pg_temp.o('B1', 'Rahim Uddin', '01611111111',     NULL,      'COMPLETED',       'PAID');
SELECT pg_temp.o('B2', 'Rahim Uddin', '+8801611111111',  NULL,      'FAILED_DELIVERY', 'UNPAID');
-- Unusable phones: two different people typed "12345" - they are NOT the same customer
SELECT pg_temp.o('S1', 'Karim', '12345', NULL, 'PENDING', 'UNPAID');
SELECT pg_temp.o('S2', 'Salma', '12345', NULL, 'PENDING', 'UNPAID');
-- International numbers: same number in two spellings
SELECT pg_temp.o('F1', 'Sam', '+1 (415) 555-2671', NULL, 'COMPLETED', 'PAID');
SELECT pg_temp.o('F2', 'Sam', '14155552671',       NULL, 'PENDING',   'UNPAID');
SELECT pg_temp.o('F3', 'Tom', '+44 7700 900123',   NULL, 'PENDING',   'UNPAID');

-- ---- 3. the EXACT query of OrderCustomerHistoryService.findMatches, as a function ----
CREATE FUNCTION pg_temp.matched(cid text, pk text) RETURNS text LANGUAGE sql AS $$
  SELECT coalesce(string_agg(num || ':' || CASE WHEN by_account AND by_phone THEN 'AP' WHEN by_account THEN 'A' WHEN by_phone THEN 'P' ELSE '-' END, ',' ORDER BY num), '')
  FROM (
    SELECT o."orderNumber" AS num,
           COALESCE(o."customerId" = cid::text, false) AS by_account,
           COALESCE(order_phone_key(o."customerPhone") = pk::text, false) AS by_phone
      FROM "orders" o
     WHERE o."deletedAt" IS NULL
       AND o."offloadedAt" IS NULL
       AND ( o."customerId" = cid::text
             OR order_phone_key(o."customerPhone") = pk::text )
     ORDER BY o."createdAt" DESC, o."id" DESC
     LIMIT 5001
  ) m
$$;
CREATE FUNCTION pg_temp.expect(label text, got text, want text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF got IS DISTINCT FROM want THEN RAISE EXCEPTION '% : got [%] expected [%]', label, got, want; END IF;
  RAISE NOTICE 'ok  %  ->  %', label, got;
END $$;

-- Anchor R1 (account + phone). Deleted R5 / offloaded R6 hidden; same-name person B1/B2 absent; R4 joins by ACCOUNT despite its other phone;

SELECT pg_temp.expect('anchor R1 (account+phone)', pg_temp.matched('u_rahim', order_phone_key('01712345678')), 'R1:AP,R2:AP,R3:P,R4:A,R7:P,R8:P');
-- Anchor R3 (guest, phone only): finds every spelling of the phone, but NOT R4 (other phone, account unknown from this order)
SELECT pg_temp.expect('anchor R3 (phone only)',        pg_temp.matched(NULL, order_phone_key('017-1234 5678')), 'R1:P,R2:P,R3:P,R7:P,R8:P');
-- Anchor R4 (account, other phone): its account orders + its own phone
SELECT pg_temp.expect('anchor R4 (account, other phone)', pg_temp.matched('u_rahim', order_phone_key('01899999999')), 'R1:A,R2:A,R4:AP');
-- Same name, different phone: its own two orders only
SELECT pg_temp.expect('anchor B1 (same name, other person)', pg_temp.matched(NULL, order_phone_key('01611111111')), 'B1:P,B2:P');
-- Unusable phone => NULL key => nothing matches (the application then shows only the anchor order)
SELECT pg_temp.expect('anchor S1 (phone too short)',   pg_temp.matched(NULL, order_phone_key('12345')), '');
-- International spelling variants collapse; a different country number does not
SELECT pg_temp.expect('anchor F1 (international)',     pg_temp.matched(NULL, order_phone_key('+1 (415) 555-2671')), 'F1:P,F2:P');
-- An account with no orders and no phone resolves to nothing (NULL params never match NULL columns)
SELECT pg_temp.expect('unknown account, no phone',      pg_temp.matched('u_nobody', NULL), '');

-- ---- 4. the index is used for the phone lookup (not a table scan) on a realistic row count ----
INSERT INTO orders (id, "orderNumber", "customerName", "customerPhone", "shippingAddress", subtotal, total, "createdAt", "updatedAt")
SELECT 'bulk_' || g, 'BULK' || g, 'Bulk ' || g, '01' || (3 + g % 7)::text || lpad((10000000 + g)::text, 8, '0'), 'a', 1, 1, now(), now()
  FROM generate_series(1, 30000) g;
ANALYZE orders;
SET LOCAL enable_seqscan = off;   -- only proves the planner CAN use the expression index for this predicate
DO $$
DECLARE l text; plan text := '';
BEGIN
  FOR l IN EXECUTE 'EXPLAIN SELECT o.id FROM orders o WHERE o."deletedAt" IS NULL AND o."offloadedAt" IS NULL AND order_phone_key(o."customerPhone") = ''8801712345678''' LOOP
    plan := plan || l || E'\n';
  END LOOP;
  IF plan NOT LIKE '%orders_customerPhoneKey_idx%' THEN RAISE EXCEPTION 'phone lookup does not use orders_customerPhoneKey_idx:%', E'\n' || plan; END IF;
  RAISE NOTICE 'ok  phone lookup uses orders_customerPhoneKey_idx';
END $$;
-- the combined (account OR phone) predicate of the service is answered from indexes too (BitmapOr), not a scan
DO $$
DECLARE l text; plan text := '';
BEGIN
  FOR l IN EXECUTE 'EXPLAIN SELECT o.id FROM orders o WHERE o."deletedAt" IS NULL AND o."offloadedAt" IS NULL AND (o."customerId" = ''u_rahim'' OR order_phone_key(o."customerPhone") = ''8801712345678'')' LOOP
    plan := plan || l || E'\n';
  END LOOP;
  IF plan NOT LIKE '%orders_customerPhoneKey_idx%' OR plan NOT LIKE '%BitmapOr%' THEN RAISE EXCEPTION 'account-or-phone lookup is not index driven:%', E'\n' || plan; END IF;
  RAISE NOTICE 'ok  account-or-phone lookup is a BitmapOr over indexes';
END $$;

-- ---- 5. AUDIT FIX: exact customer-wide totals beyond the 5,000 list cap, by database aggregation (the service's countByStatus query) ----
-- Rahim's identity already has R1,R2 (COMPLETED) R3 (FAILED_DELIVERY) R4 (CANCELLED) R7 (SHIPPED) R8 (PENDING) visible.
-- Add 5,200 more: 3,000 COMPLETED + 1,200 FAILED_DELIVERY + 1,000 PENDING, mixed account / phone spellings, plus hidden and stranger orders.
INSERT INTO orders (id, "orderNumber", "customerName", "customerPhone", "customerId", "shippingAddress", subtotal, total, status, "paymentStatus", "createdAt", "updatedAt")
SELECT 'big_' || g, 'BIG' || g, 'Rahim Uddin',
       (ARRAY['01712345678','+8801712345678','017-1234 5678','008801712345678'])[1 + g % 4],
       CASE WHEN g % 3 = 0 THEN 'u_rahim' END,
       'a', 1, 1,
       (CASE WHEN g <= 3000 THEN 'COMPLETED' WHEN g <= 4200 THEN 'FAILED_DELIVERY' ELSE 'PENDING' END)::"OrderStatus",
       'UNPAID', now() - (g || ' minutes')::interval, now()
  FROM generate_series(1, 5200) g;
-- hidden (must not count): 50 soft-deleted COMPLETED, 50 offloaded FAILED_DELIVERY; and 80 COMPLETED of a different customer with the same name
INSERT INTO orders (id, "orderNumber", "customerName", "customerPhone", "shippingAddress", subtotal, total, status, "paymentStatus", "deletedAt", "offloadedAt", "createdAt", "updatedAt")
SELECT 'hid_' || g, 'HID' || g, 'Rahim Uddin', '01712345678', 'a', 1, 1,
       (CASE WHEN g <= 50 THEN 'COMPLETED' ELSE 'FAILED_DELIVERY' END)::"OrderStatus", 'UNPAID',
       CASE WHEN g <= 50 THEN now() END, CASE WHEN g > 50 THEN now() END, now(), now()
  FROM generate_series(1, 100) g;
INSERT INTO orders (id, "orderNumber", "customerName", "customerPhone", "shippingAddress", subtotal, total, status, "paymentStatus", "createdAt", "updatedAt")
SELECT 'str_' || g, 'STR' || g, 'Rahim Uddin', '01611111111', 'a', 1, 1, 'COMPLETED', 'UNPAID', now(), now() FROM generate_series(1, 80) g;
ANALYZE orders;

CREATE FUNCTION pg_temp.exact_totals(cid text, pk text) RETURNS text LANGUAGE sql AS $$
  SELECT coalesce(string_agg(status || '=' || n, ',' ORDER BY status), '') FROM (
    SELECT o."status"::text AS status, COUNT(*)::int AS n
      FROM "orders" o
     WHERE o."deletedAt" IS NULL
       AND o."offloadedAt" IS NULL
       AND ( o."customerId" = cid::text OR order_phone_key(o."customerPhone") = pk::text )
     GROUP BY o."status") t
$$;
-- 5,206 live orders in the identity (> the 5,000 cap): COMPLETED 3002, FAILED_DELIVERY 1201, PENDING 1001, CANCELLED 1, SHIPPED 1
SELECT pg_temp.expect('exact totals > 5,000 (registered)', pg_temp.exact_totals('u_rahim', order_phone_key('01712345678')),
                      'CANCELLED=1,COMPLETED=3002,FAILED_DELIVERY=1201,PENDING=1001,SHIPPED=1');
-- guest (phone only): the account-only order R4 (other phone) is not part of it
SELECT pg_temp.expect('exact totals > 5,000 (guest, phone only)', pg_temp.exact_totals(NULL, order_phone_key('017-1234 5678')),
                      'COMPLETED=3002,FAILED_DELIVERY=1201,PENDING=1001,SHIPPED=1');
SELECT pg_temp.expect('exact totals: other customer, same name', pg_temp.exact_totals(NULL, order_phone_key('01611111111')), 'COMPLETED=81,FAILED_DELIVERY=1');
-- the sum really exceeds the list cap, and the capped list query (LIMIT 5001) cannot see it all
SELECT pg_temp.expect('list query is capped at 5001 rows while the aggregate is exact',
  (SELECT count(*)::text FROM (SELECT 1 FROM orders o WHERE o."deletedAt" IS NULL AND o."offloadedAt" IS NULL AND (o."customerId" = 'u_rahim' OR order_phone_key(o."customerPhone") = order_phone_key('01712345678')) LIMIT 5001) x), '5001');

-- the aggregate is answered from the indexes (BitmapOr of customerId + phone-key), not by a scan of "orders"
SET LOCAL enable_seqscan = off;
DO $$
DECLARE l text; plan text := '';
BEGIN
  FOR l IN EXECUTE 'EXPLAIN SELECT o."status"::text, COUNT(*) FROM orders o WHERE o."deletedAt" IS NULL AND o."offloadedAt" IS NULL AND (o."customerId" = ''u_rahim'' OR order_phone_key(o."customerPhone") = ''8801712345678'') GROUP BY o."status"' LOOP
    plan := plan || l || E'\n';
  END LOOP;
  IF plan LIKE '%Seq Scan%' OR plan NOT LIKE '%BitmapOr%' OR plan NOT LIKE '%orders_customerPhoneKey_idx%' THEN
    RAISE EXCEPTION 'exact aggregate is not index driven:%', E'\n' || plan;
  END IF;
  RAISE NOTICE 'ok  exact aggregate is index driven (BitmapOr, no Seq Scan)';
END $$;

ROLLBACK;
