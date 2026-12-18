-- New, isolated tables only — the existing "subscribers" table is
-- untouched.
CREATE TYPE "NewsletterCampaignStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'COMPLETED_WITH_ERRORS');
CREATE TYPE "NewsletterRecipientStatus" AS ENUM ('PENDING', 'SENT', 'FAILED');

CREATE TABLE "newsletter_campaigns" (
    "id" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "status" "NewsletterCampaignStatus" NOT NULL DEFAULT 'PENDING',
    "totalRecipients" INTEGER NOT NULL DEFAULT 0,
    "sentCount" INTEGER NOT NULL DEFAULT 0,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "newsletter_campaigns_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "newsletter_recipients" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "status" "NewsletterRecipientStatus" NOT NULL DEFAULT 'PENDING',
    "failureReason" TEXT,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "newsletter_recipients_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "newsletter_recipients_campaignId_email_key" ON "newsletter_recipients"("campaignId", "email");
CREATE INDEX "newsletter_recipients_campaignId_status_idx" ON "newsletter_recipients"("campaignId", "status");

ALTER TABLE "newsletter_recipients" ADD CONSTRAINT "newsletter_recipients_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "newsletter_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
