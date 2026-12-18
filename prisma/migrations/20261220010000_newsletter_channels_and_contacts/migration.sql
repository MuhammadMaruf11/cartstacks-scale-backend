-- Newsletter: contacts (name/phone/extra emails/per-channel status), 3 channels, durable DB-driven
-- delivery state, duplicate-send protection. Additive / widening changes only; existing rows are kept.

CREATE TYPE "ContactChannelStatus" AS ENUM ('NONE', 'PENDING', 'SENT', 'FAILED');
CREATE TYPE "NewsletterChannel" AS ENUM ('EMAIL', 'WHATSAPP', 'SMS');
ALTER TYPE "NewsletterRecipientStatus" ADD VALUE IF NOT EXISTS 'SENDING';
ALTER TYPE "NewsletterRecipientStatus" ADD VALUE IF NOT EXISTS 'SKIPPED';

-- subscribers: email becomes optional (phone-only contacts), plus the new columns
ALTER TABLE "subscribers" ALTER COLUMN "email" DROP NOT NULL;
ALTER TABLE "subscribers"
  ADD COLUMN "extraEmails" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "name" TEXT,
  ADD COLUMN "phone" TEXT,
  ADD COLUMN "source" TEXT NOT NULL DEFAULT 'signup',
  ADD COLUMN "emailStatus" "ContactChannelStatus" NOT NULL DEFAULT 'NONE',
  ADD COLUMN "emailStatusAt" TIMESTAMP(3),
  ADD COLUMN "emailError" TEXT,
  ADD COLUMN "whatsappStatus" "ContactChannelStatus" NOT NULL DEFAULT 'NONE',
  ADD COLUMN "whatsappStatusAt" TIMESTAMP(3),
  ADD COLUMN "whatsappError" TEXT,
  ADD COLUMN "smsStatus" "ContactChannelStatus" NOT NULL DEFAULT 'NONE',
  ADD COLUMN "smsStatusAt" TIMESTAMP(3),
  ADD COLUMN "smsError" TEXT;
CREATE INDEX "subscribers_phone_idx" ON "subscribers"("phone");
CREATE INDEX "subscribers_createdAt_idx" ON "subscribers"("createdAt");

-- campaigns
ALTER TABLE "newsletter_campaigns"
  ADD COLUMN "channel" "NewsletterChannel" NOT NULL DEFAULT 'EMAIL',
  ADD COLUMN "idempotencyKey" TEXT,
  ADD COLUMN "createdById" TEXT;
CREATE UNIQUE INDEX "newsletter_campaigns_idempotencyKey_key" ON "newsletter_campaigns"("idempotencyKey");

-- recipients: generic target (email or phone). Existing rows: target = their email.
ALTER TABLE "newsletter_recipients"
  ADD COLUMN "target" TEXT,
  ADD COLUMN "phone" TEXT,
  ADD COLUMN "name" TEXT,
  ADD COLUMN "subscriberId" TEXT,
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "nextAttemptAt" TIMESTAMP(3),
  ADD COLUMN "lockedAt" TIMESTAMP(3),
  ADD COLUMN "providerMessageId" TEXT;
UPDATE "newsletter_recipients" SET "target" = "email" WHERE "target" IS NULL;
ALTER TABLE "newsletter_recipients" ALTER COLUMN "target" SET NOT NULL;
ALTER TABLE "newsletter_recipients" ALTER COLUMN "email" DROP NOT NULL;
DROP INDEX IF EXISTS "newsletter_recipients_campaignId_email_key";
CREATE UNIQUE INDEX "newsletter_recipients_campaignId_target_key" ON "newsletter_recipients"("campaignId", "target");
CREATE INDEX "newsletter_recipients_status_nextAttemptAt_idx" ON "newsletter_recipients"("status", "nextAttemptAt");
