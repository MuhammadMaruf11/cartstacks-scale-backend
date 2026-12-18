-- ABANDONED-CART RECOVERY: send lease + unknown-outcome flag (Phase 10A reliability fix)
--
-- ADDITIVE ONLY: three columns on "abandoned_cart_emails". Nothing is dropped or rewritten except the one backfill
-- below, which only FLAGS rows (it never changes a status or re-queues anything).
--   leaseExpiresAt  renewed by the sender while it works; an expired lease means the sender died
--   sendStartedAt   set immediately before the provider is called; such a row may already have been accepted
--   outcomeUnknown  we cannot tell whether the provider accepted it; never retried automatically, no admin retry
-- Must come after 20261231020000_abandoned_cart_recovery. Not applied by the application at start-up: run
-- `prisma migrate deploy` in your normal release step.
-- Rollback (manual): ALTER TABLE "abandoned_cart_emails" DROP COLUMN "leaseExpiresAt", DROP COLUMN "sendStartedAt",
--   DROP COLUMN "outcomeUnknown";

ALTER TABLE "abandoned_cart_emails"
  ADD COLUMN "leaseExpiresAt" TIMESTAMP(3),
  ADD COLUMN "sendStartedAt" TIMESTAMP(3),
  ADD COLUMN "outcomeUnknown" BOOLEAN NOT NULL DEFAULT false;

-- Rows the previous version already recorded as "outcome unknown" must stay un-retryable under the new rules.
UPDATE "abandoned_cart_emails"
SET "outcomeUnknown" = true
WHERE "status" = 'FAILED'
  AND ("lastError" LIKE 'Interrupted while sending%' OR "lastError" LIKE 'Outcome unknown%');
