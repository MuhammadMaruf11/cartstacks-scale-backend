-- Newsletter recipients whose send outcome is unknown must never be retried automatically.
ALTER TABLE "newsletter_recipients" ADD COLUMN "outcomeUnknown" BOOLEAN NOT NULL DEFAULT false;
-- Rows already marked FAILED by the stale-lock recovery have exactly that meaning.
UPDATE "newsletter_recipients" SET "outcomeUnknown" = true
 WHERE "status" = 'FAILED' AND "failureReason" LIKE 'Outcome unknown%';
