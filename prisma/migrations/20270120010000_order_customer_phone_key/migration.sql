-- Mini Phase 05 - Customer Order History: reliable customer identity by PHONE NUMBER.
--
-- Orders store the phone exactly as typed ("01712-345678", "+8801712345678", "880 1712 345678" ...), so a plain equality on
-- "customerPhone" would split one customer into several. order_phone_key() reduces any of those to ONE canonical key
-- ("8801712345678"); an index on it lets the order-history lookup find every order of a customer without scanning "orders".
--
-- The rules are identical to orderPhoneKey() in src/modules/orders/customer-history/customer-phone-key.ts (a test locks that):
--   1. keep digits only
--   2. local Bangladeshi mobile 01[3-9]xxxxxxxx  -> prefix 88
--      880 + stray trunk 0 (+880 01712345678)    -> drop that 0
--      otherwise                                 -> drop a leading 00 (international dialling prefix)
--   3. fewer than 8 digits -> NULL (not a usable identity; NULL never equals anything, so such orders never match by phone)
--
-- Additive and idempotent: one function + one index; no table or column changes, nothing is rewritten or back-filled.
CREATE OR REPLACE FUNCTION order_phone_key(p text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT CASE
           WHEN length(k.d) >= 8 THEN k.d
           ELSE NULL
         END
    FROM (
      SELECT CASE
               WHEN s.d ~ '^01[3-9][0-9]{8}$'  THEN '88' || s.d
               WHEN s.d ~ '^88001[3-9][0-9]{8}$' THEN '880' || substr(s.d, 5)
               ELSE regexp_replace(s.d, '^00', '')
             END AS d
        FROM (SELECT regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g') AS d) s
    ) k
$$;

CREATE INDEX IF NOT EXISTS "orders_customerPhoneKey_idx" ON "orders" (order_phone_key("customerPhone"));
