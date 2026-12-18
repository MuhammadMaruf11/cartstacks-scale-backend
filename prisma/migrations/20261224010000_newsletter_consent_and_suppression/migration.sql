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

-- Legacy rows. NOBODY is opted in by this migration. The historical public form recorded no consent wording, no
-- checkbox and no evidence, only an address and a timestamp, so consent cannot be demonstrated for those rows.
-- Contacts that came from the public form (source = 'signup') are only MARKED as legacy sign-ups
-- (consentSource = 'legacy_signup', consentStatus stays NONE); an admin can later confirm them in one explicit,
-- audited action that records a note (Newsletter > Contacts > "Confirm legacy sign-ups"). Contacts added by an
-- admin or imported (source 'admin' / 'import') also stay NONE. Nothing is emailed until consent is recorded.
UPDATE "subscribers"
   SET "consentSource" = 'legacy_signup',
       "consentNote" = 'Subscribed through the public newsletter form before consent evidence was recorded. Not marketable until an admin confirms legacy sign-ups.'
 WHERE "source" = 'signup';

-- Consent/suppression lookups compare against LOWER-CASE addresses using the unique index (no lower() scans). New
-- writes are normalised by the application; this lower-cases EXISTING rows. Only addresses that are unique
-- case-insensitively are rewritten (grouped join, linear). If two contacts differ only by case (e.g. A@x.com and
-- a@X.com) both are left untouched: rewriting them would violate the unique index, and an untouched mixed-case
-- address simply never matches a lookup, which fails safe (excluded, never emailed by mistake).
UPDATE "subscribers" s
   SET "email" = u."e"
  FROM (
        SELECT lower(btrim("email")) AS "e"
          FROM "subscribers"
         WHERE "email" IS NOT NULL
         GROUP BY lower(btrim("email"))
        HAVING count(*) = 1
       ) u
 WHERE s."email" IS NOT NULL
   AND lower(btrim(s."email")) = u."e"
   AND s."email" <> u."e";

-- extraEmails lookups use "has"/"hasSome" (array containment): index them.
CREATE INDEX "subscribers_extraEmails_idx" ON "subscribers" USING GIN ("extraEmails");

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
