-- Mini Phase 15A - one generated coupon per customer phone number.
--
-- Adds "coupons"."generatedPhoneKey" (nullable, UNIQUE): the canonical phone key (order_phone_key(), created by
-- 20270120010000_order_customer_phone_key) of the customer an AUTO-GENERATED coupon was issued to. PostgreSQL unique
-- indexes allow many NULLs, so manually created coupons (NULL) are unaffected.
--
-- Back-fill (existing data is only READ and the new column is set; no coupon row is deleted, deactivated or otherwise
-- changed): a coupon counts as generated when it has a phoneNumber AND (a sourceOrderId OR a THANKYOU- code; the code
-- check covers generated coupons whose source order was later hard-deleted, which nulls sourceOrderId).
-- If a phone key already has several generated coupons (the old code issued one per order), ONLY the oldest one
-- (by source-order creation time, then id) receives the key. The others keep working exactly as before but stay NULL, so
-- the unique index can be created and no data has to be removed. Phone numbers that do not normalise (< 8 digits) get NULL.
ALTER TABLE "coupons" ADD COLUMN IF NOT EXISTS "generatedPhoneKey" TEXT;

WITH candidates AS (
  SELECT c."id",
         order_phone_key(c."phoneNumber") AS k,
         ROW_NUMBER() OVER (
           PARTITION BY order_phone_key(c."phoneNumber")
           ORDER BY o."createdAt" ASC NULLS LAST, c."id" ASC
         ) AS rn
    FROM "coupons" c
    LEFT JOIN "orders" o ON o."id" = c."sourceOrderId"
   WHERE c."phoneNumber" IS NOT NULL
     AND (c."sourceOrderId" IS NOT NULL OR c."code" LIKE 'THANKYOU-%')
     AND order_phone_key(c."phoneNumber") IS NOT NULL
     AND c."generatedPhoneKey" IS NULL
)
UPDATE "coupons" c
   SET "generatedPhoneKey" = cand.k
  FROM candidates cand
 WHERE c."id" = cand."id"
   AND cand.rn = 1
   AND NOT EXISTS (SELECT 1 FROM "coupons" x WHERE x."generatedPhoneKey" = cand.k);

CREATE UNIQUE INDEX IF NOT EXISTS "coupons_generatedPhoneKey_key" ON "coupons"("generatedPhoneKey");
