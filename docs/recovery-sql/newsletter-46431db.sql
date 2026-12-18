-- Newsletter & marketing compliance (Serial 03). Additive only: no column/table/index is dropped or rewritten.
--  * marketing consent + evidence on subscribers
--  * durable per-channel suppression list (opt-outs) keyed by normalised address
--  * campaign PAUSED state, recipient SUPPRESSED state

CREATE TYPE "MarketingConsentStatus" AS ENUM ('NONE', 'OPTED_IN', 'WITHDRAWN');
CREATE TYPE "SuppressionReason" AS ENUM ('UNSUBSCRIBED', 'ADMIN_BLOCK');

-- New enum values are added here and deliberately NOT used in this file (PostgreSQL cannot use a value added in
-- the same transaction).
ALTER TYPE "NewsletterCampaignStatus" ADD VALUE IF NOT EXISTS 'PAUSED';
ALTER TYPE "NewsletterRecipientStatus" ADD VALUE IF NOT EXISTS 'SUPPRESSED';

ALTER TABLE "subscribers"
  ADD COLUMN "consentStatus" "MarketingConsentStatus" NOT NULL DEFAULT 'NONE',
  ADD COLUMN "consentAt" TIMESTAMP(3),
  ADD COLUMN "consentSource" TEXT,
  ADD COLUMN "consentNote" TEXT,
  ADD COLUMN "consentTextVersion" TEXT,
  ADD COLUMN "consentRecordedById" TEXT,
  ADD COLUMN "withdrawnAt" TIMESTAMP(3);
CREATE INDEX "subscribers_consentStatus_idx" ON "subscribers"("consentStatus");

-- Legacy rows. The ONLY contacts with a consent basis today are people who typed their own address into the public
-- "Subscribe" form (source = 'signup'): they are backfilled as OPTED_IN with a clearly-labelled legacy source and
-- their sign-up time as the consent time. Contacts added by an admin or imported from a file (source 'admin' /
-- 'import') have NO recorded consent and stay NONE: they are not emailed until an admin records consent evidence.
UPDATE "subscribers"
   SET "consentStatus" = 'OPTED_IN',
       "consentAt" = "createdAt",
       "consentSource" = 'legacy_signup',
       "consentNote" = 'Backfilled: the contact subscribed through the public newsletter form before consent evidence was recorded'
 WHERE "source" = 'signup';

CREATE TABLE "marketing_suppressions" (
    "id" TEXT NOT NULL,
    "channel" "NewsletterChannel" NOT NULL,
    "target" TEXT NOT NULL,
    "reason" "SuppressionReason" NOT NULL DEFAULT 'UNSUBSCRIBED',
    "source" TEXT NOT NULL,
    "campaignId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "liftedAt" TIMESTAMP(3),
    "liftedById" TEXT,
    "liftNote" TEXT,

    CONSTRAINT "marketing_suppressions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "marketing_suppressions_channel_target_key" ON "marketing_suppressions"("channel", "target");
CREATE INDEX "marketing_suppressions_liftedAt_idx" ON "marketing_suppressions"("liftedAt");

ALTER TABLE "newsletter_campaigns" ADD COLUMN "pausedAt" TIMESTAMP(3);
