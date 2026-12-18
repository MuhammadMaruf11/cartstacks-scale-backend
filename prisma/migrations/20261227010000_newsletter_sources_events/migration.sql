-- NEWSLETTER V1: recipient sources, durable recipient audit/SSE event log, manual bulk e-mail recipients.
--
-- ADDITIVE ONLY. No existing row is rewritten except the implicit DEFAULT of the new NOT NULL "updatedAt" column
-- (PostgreSQL >= 11 stores a constant-expression default without rewriting the table; now() is evaluated once).
-- Safe to run with the app stopped or running, but it must come AFTER 20261225010000_newsletter_claim_ownership
-- (which requires all old app instances to be stopped). Nothing is backfilled: existing recipients keep
-- sourceType/sources/manualRecipientId = NULL and have no history events (history starts at deployment);
-- the UI shows "unknown source" for them. Rollback (manual, destructive to the new data only):
--   DROP TABLE newsletter_recipient_events; DROP TABLE newsletter_manual_recipients;
--   ALTER TABLE newsletter_recipients DROP COLUMN "sourceType", DROP COLUMN "sources", DROP COLUMN "manualRecipientId", DROP COLUMN "updatedAt";
--   ALTER TABLE newsletter_campaigns DROP COLUMN "audienceSummary";

ALTER TABLE "newsletter_campaigns" ADD COLUMN IF NOT EXISTS "audienceSummary" JSONB;

ALTER TABLE "newsletter_recipients"
  ADD COLUMN IF NOT EXISTS "sourceType" TEXT,
  ADD COLUMN IF NOT EXISTS "sources" JSONB,
  ADD COLUMN IF NOT EXISTS "manualRecipientId" TEXT,
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX IF NOT EXISTS "newsletter_recipients_campaignId_updatedAt_idx" ON "newsletter_recipients"("campaignId", "updatedAt");
CREATE INDEX IF NOT EXISTS "newsletter_recipients_campaignId_sourceType_idx" ON "newsletter_recipients"("campaignId", "sourceType");

CREATE TABLE IF NOT EXISTS "newsletter_recipient_events" (
  "id" BIGSERIAL NOT NULL,
  "campaignId" TEXT NOT NULL,
  "recipientId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "fromStatus" TEXT,
  "toStatus" TEXT,
  "attempt" INTEGER,
  "reason" TEXT,
  "providerMessageId" TEXT,
  "actorId" TEXT,
  "sourceType" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "newsletter_recipient_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "newsletter_recipient_events_campaignId_id_idx" ON "newsletter_recipient_events"("campaignId", "id");
CREATE INDEX IF NOT EXISTS "newsletter_recipient_events_recipientId_id_idx" ON "newsletter_recipient_events"("recipientId", "id");
DO $$ BEGIN
  ALTER TABLE "newsletter_recipient_events" ADD CONSTRAINT "newsletter_recipient_events_campaignId_fkey"
    FOREIGN KEY ("campaignId") REFERENCES "newsletter_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "newsletter_recipient_events" ADD CONSTRAINT "newsletter_recipient_events_recipientId_fkey"
    FOREIGN KEY ("recipientId") REFERENCES "newsletter_recipients"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "newsletter_manual_recipients" (
  "id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "normalizedEmail" TEXT NOT NULL,
  "name" TEXT,
  "notes" TEXT,
  "sourceLabel" TEXT,
  "consentStatus" "MarketingConsentStatus" NOT NULL DEFAULT 'NONE',
  "consentAt" TIMESTAMP(3),
  "consentNote" TEXT,
  "consentRecordedById" TEXT,
  "withdrawnAt" TIMESTAMP(3),
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "newsletter_manual_recipients_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "newsletter_manual_recipients_normalizedEmail_key" ON "newsletter_manual_recipients"("normalizedEmail");
CREATE INDEX IF NOT EXISTS "newsletter_manual_recipients_createdAt_idx" ON "newsletter_manual_recipients"("createdAt");
CREATE INDEX IF NOT EXISTS "newsletter_manual_recipients_consentStatus_idx" ON "newsletter_manual_recipients"("consentStatus");
