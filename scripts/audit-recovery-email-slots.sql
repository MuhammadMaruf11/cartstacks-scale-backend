-- READ-ONLY diagnostics for migration 20270103010000_recovery_email_single_slot.
-- Run before deploying:  psql "$DATABASE_URL" -f scripts/audit-recovery-email-slots.sql
-- Every query should return 0 rows. Nothing here modifies data.
--
-- MANUAL RECONCILIATION (only if rows appear): for each listed parent, decide which single e-mail row is the
-- real one using the provider's delivery log. Keep that one; for the surplus rows set status = 'CANCELLED'
-- (never delete them - history must be preserved), e.g.
--   UPDATE abandoned_cart_emails SET status = 'CANCELLED', "lastError" = 'reconciled_duplicate_slot' WHERE id = '<surplus id>';
-- A surplus FAILED+outcomeUnknown row may be re-labelled the same way once you have confirmed it was NOT delivered.
-- Then re-run this script, then deploy.

-- 10A: abandoned carts with more than one blocking e-mail
SELECT 'abandoned_cart' AS system, "recoveryId" AS parent_id, count(*) AS blocking_rows,
       array_agg(id ORDER BY "sequence") AS email_ids,
       array_agg(status::text || CASE WHEN "outcomeUnknown" THEN '(unknown)' ELSE '' END ORDER BY "sequence") AS states
FROM abandoned_cart_emails
WHERE status IN ('PENDING','SENDING') OR (status = 'FAILED' AND "outcomeUnknown" = true)
GROUP BY "recoveryId" HAVING count(*) > 1;

-- 10B: incomplete checkouts with more than one blocking e-mail
SELECT 'incomplete_checkout' AS system, "checkoutId" AS parent_id, count(*) AS blocking_rows,
       array_agg(id ORDER BY "sequence") AS email_ids,
       array_agg(status::text || CASE WHEN "outcomeUnknown" THEN '(unknown)' ELSE '' END ORDER BY "sequence") AS states
FROM incomplete_checkout_emails
WHERE status IN ('PENDING','SENDING') OR (status = 'FAILED' AND "outcomeUnknown" = true)
GROUP BY "checkoutId" HAVING count(*) > 1;
