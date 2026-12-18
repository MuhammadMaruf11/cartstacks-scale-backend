-- INCOMPLETE CHECKOUT RECOVERY (Phase 10B)
--
-- ADDITIVE ONLY: three enums and three new tables. No existing table is altered, no existing row is touched, nothing is
-- backfilled or dropped. The recovery e-mail status enum "RecoveryEmailStatus" from Phase 10A is REUSED (same lifecycle).
-- Must come after 20270101010000_order_import_infrastructure. Not applied by the application at start-up: run
-- `prisma migrate deploy` in your normal release step.
--
-- Data minimisation: no card/payment data, no password, no OTP and no postal address is stored. Contact details exist
-- only for a GUEST who typed them into checkout (contactEmail / contactPhone); a signed-in customer is referenced by id.
--
-- Rollback (manual, removes only what this migration created):
--   DROP TABLE "incomplete_checkout_events"; DROP TABLE "incomplete_checkout_emails"; DROP TABLE "incomplete_checkouts";
--   DROP TYPE "IncompleteCheckoutStage"; DROP TYPE "IncompleteCheckoutStatus";

-- CreateEnum
CREATE TYPE "IncompleteCheckoutStatus" AS ENUM ('ACTIVE', 'COMPLETED', 'EXPIRED', 'CLOSED', 'DISABLED');
CREATE TYPE "IncompleteCheckoutStage" AS ENUM ('STARTED', 'CONTACT', 'SHIPPING', 'PAYMENT', 'PLACING');

-- CreateTable
CREATE TABLE "incomplete_checkouts" (
    "id" TEXT NOT NULL,
    "attemptKey" TEXT NOT NULL,
    "customerId" TEXT,
    "contactEmail" TEXT,
    "contactPhone" TEXT,
    "status" "IncompleteCheckoutStatus" NOT NULL DEFAULT 'ACTIVE',
    "stage" "IncompleteCheckoutStage" NOT NULL DEFAULT 'STARTED',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "itemCount" INTEGER NOT NULL,
    "cartValue" DECIMAL(12,2) NOT NULL,
    "itemsSnapshot" JSONB NOT NULL,
    "deliveryZoneId" TEXT,
    "couponCode" TEXT,
    "eligibleAt" TIMESTAMP(3),
    "emailsSent" INTEGER NOT NULL DEFAULT 0,
    "lastEmailAt" TIMESTAMP(3),
    "nextEmailAt" TIMESTAMP(3),
    "openedAt" TIMESTAMP(3),
    "redeemedAt" TIMESTAMP(3),
    "disabledAt" TIMESTAMP(3),
    "disabledById" TEXT,
    "closedAt" TIMESTAMP(3),
    "closedReason" TEXT,
    "completedAt" TIMESTAMP(3),
    "orderId" TEXT,
    "completedValue" DECIMAL(12,2),
    "recoveredAt" TIMESTAMP(3),
    "recoveredFromId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "incomplete_checkouts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "incomplete_checkout_emails" (
    "id" TEXT NOT NULL,
    "checkoutId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "trigger" TEXT NOT NULL DEFAULT 'auto',
    "status" "RecoveryEmailStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimToken" TEXT,
    "claimedAt" TIMESTAMP(3),
    "leaseExpiresAt" TIMESTAMP(3),
    "sendStartedAt" TIMESTAMP(3),
    "outcomeUnknown" BOOLEAN NOT NULL DEFAULT false,
    "sentAt" TIMESTAMP(3),
    "lastError" TEXT,
    "providerMessageId" TEXT,
    "tokenHash" TEXT,
    "tokenExpiresAt" TIMESTAMP(3),
    "openedAt" TIMESTAMP(3),
    "redeemedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "incomplete_checkout_emails_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "incomplete_checkout_events" (
    "id" TEXT NOT NULL,
    "checkoutId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "incomplete_checkout_events_pkey" PRIMARY KEY ("id")
);

-- Uniqueness = the duplicate guards
CREATE UNIQUE INDEX "incomplete_checkouts_attemptKey_key" ON "incomplete_checkouts"("attemptKey");
CREATE UNIQUE INDEX "incomplete_checkouts_orderId_key" ON "incomplete_checkouts"("orderId");
CREATE UNIQUE INDEX "incomplete_checkout_emails_tokenHash_key" ON "incomplete_checkout_emails"("tokenHash");
CREATE UNIQUE INDEX "incomplete_checkout_emails_checkoutId_sequence_key" ON "incomplete_checkout_emails"("checkoutId", "sequence");
CREATE UNIQUE INDEX "incomplete_checkout_events_checkoutId_eventKey_key" ON "incomplete_checkout_events"("checkoutId", "eventKey");

-- At most ONE live attempt per owner. Partial unique indexes (raw SQL only: Prisma cannot model them), so two racing
-- requests, or a restarted checkout, can never leave two ACTIVE attempts for the same customer / guest address / guest
-- phone. A finished attempt (COMPLETED / EXPIRED / CLOSED / DISABLED) does not block a new one.
CREATE UNIQUE INDEX "incomplete_checkouts_customer_active_key" ON "incomplete_checkouts"("customerId")
  WHERE "status" = 'ACTIVE' AND "customerId" IS NOT NULL;
CREATE UNIQUE INDEX "incomplete_checkouts_guest_email_active_key" ON "incomplete_checkouts"("contactEmail")
  WHERE "status" = 'ACTIVE' AND "customerId" IS NULL AND "contactEmail" IS NOT NULL;
CREATE UNIQUE INDEX "incomplete_checkouts_guest_phone_active_key" ON "incomplete_checkouts"("contactPhone")
  WHERE "status" = 'ACTIVE' AND "customerId" IS NULL AND "contactEmail" IS NULL AND "contactPhone" IS NOT NULL;

-- Indexes for the scheduler, the order-completion sweep and the admin list
CREATE INDEX "incomplete_checkouts_status_nextEmailAt_idx" ON "incomplete_checkouts"("status", "nextEmailAt");
CREATE INDEX "incomplete_checkouts_status_lastActivityAt_idx" ON "incomplete_checkouts"("status", "lastActivityAt");
CREATE INDEX "incomplete_checkouts_customerId_idx" ON "incomplete_checkouts"("customerId");
CREATE INDEX "incomplete_checkouts_contactEmail_idx" ON "incomplete_checkouts"("contactEmail");
CREATE INDEX "incomplete_checkouts_contactPhone_idx" ON "incomplete_checkouts"("contactPhone");
CREATE INDEX "incomplete_checkouts_startedAt_idx" ON "incomplete_checkouts"("startedAt");
CREATE INDEX "incomplete_checkout_emails_status_nextAttemptAt_idx" ON "incomplete_checkout_emails"("status", "nextAttemptAt");
CREATE INDEX "incomplete_checkout_emails_status_sentAt_idx" ON "incomplete_checkout_emails"("status", "sentAt");
CREATE INDEX "incomplete_checkout_events_type_createdAt_idx" ON "incomplete_checkout_events"("type", "createdAt");

-- Foreign keys
ALTER TABLE "incomplete_checkouts" ADD CONSTRAINT "incomplete_checkouts_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "incomplete_checkouts" ADD CONSTRAINT "incomplete_checkouts_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "incomplete_checkout_emails" ADD CONSTRAINT "incomplete_checkout_emails_checkoutId_fkey" FOREIGN KEY ("checkoutId") REFERENCES "incomplete_checkouts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "incomplete_checkout_events" ADD CONSTRAINT "incomplete_checkout_events_checkoutId_fkey" FOREIGN KEY ("checkoutId") REFERENCES "incomplete_checkouts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
