-- Recovery e-mail: at most ONE "blocking" e-mail row per recovery record (Phase 10A + 10B).
--
-- Blocking = status PENDING, status SENDING, or status FAILED with "outcomeUnknown" = true
-- (the provider may already have delivered it). Enforced with PARTIAL UNIQUE INDEXES so a stale
-- application pre-read can never let a retry / manual send / scheduler create a second one.
--
-- SAFE FOR EXISTING DATA: this migration only ADDS two indexes. It never deletes or rewrites an
-- e-mail row. If existing rows already violate the rule the migration STOPS with an explanation
-- (nothing is changed) so a human can reconcile them first - see scripts/audit-recovery-email-slots.sql.
-- Prisma's schema language cannot express partial indexes, so they live only in this SQL (same as
-- other raw-SQL objects in this history); schema.prisma is intentionally unchanged.

DO $$
DECLARE
  n_cart int;
  n_chk  int;
BEGIN
  SELECT count(*) INTO n_cart FROM (
    SELECT "recoveryId" FROM "abandoned_cart_emails"
    WHERE "status" IN ('PENDING','SENDING') OR ("status" = 'FAILED' AND "outcomeUnknown" = true)
    GROUP BY "recoveryId" HAVING count(*) > 1) d;
  SELECT count(*) INTO n_chk FROM (
    SELECT "checkoutId" FROM "incomplete_checkout_emails"
    WHERE "status" IN ('PENDING','SENDING') OR ("status" = 'FAILED' AND "outcomeUnknown" = true)
    GROUP BY "checkoutId" HAVING count(*) > 1) d;
  IF n_cart > 0 OR n_chk > 0 THEN
    RAISE EXCEPTION 'recovery_email_single_slot: % abandoned-cart recovery(ies) and % incomplete-checkout(s) already have more than one blocking e-mail row. Nothing was changed. Run scripts/audit-recovery-email-slots.sql (read-only), reconcile manually (e.g. mark the surplus PENDING rows CANCELLED after confirming with the provider logs), then re-run the migration.', n_cart, n_chk;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "abandoned_cart_emails_one_blocking_per_recovery"
  ON "abandoned_cart_emails" ("recoveryId")
  WHERE "status" IN ('PENDING','SENDING') OR ("status" = 'FAILED' AND "outcomeUnknown" = true);

CREATE UNIQUE INDEX IF NOT EXISTS "incomplete_checkout_emails_one_blocking_per_checkout"
  ON "incomplete_checkout_emails" ("checkoutId")
  WHERE "status" IN ('PENDING','SENDING') OR ("status" = 'FAILED' AND "outcomeUnknown" = true);
