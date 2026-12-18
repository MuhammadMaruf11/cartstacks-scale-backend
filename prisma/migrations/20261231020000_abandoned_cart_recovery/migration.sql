-- ABANDONED-CART RECOVERY (Phase 10A)
--
-- ADDITIVE ONLY. One nullable column on "carts" (existing rows keep NULL = guest cart, never contacted), two new
-- enums, two new tables. No existing row is rewritten, nothing is backfilled, nothing is dropped.
-- Must come after 20261230010000_google_identity. Not applied by the application at start-up: run
-- `prisma migrate deploy` in your normal release step.
-- Rollback (manual, removes only what this migration created):
--   DROP TABLE "abandoned_cart_emails"; DROP TABLE "abandoned_cart_recoveries";
--   DROP TYPE "RecoveryEmailStatus"; DROP TYPE "AbandonedCartStatus";
--   ALTER TABLE "carts" DROP COLUMN "customerId";

-- CreateEnum
CREATE TYPE "AbandonedCartStatus" AS ENUM ('ABANDONED', 'RECOVERED', 'DISABLED', 'CLOSED');
CREATE TYPE "RecoveryEmailStatus" AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED', 'CANCELLED');

-- AlterTable: a synced cart of a signed-in customer (one per customer)
ALTER TABLE "carts" ADD COLUMN "customerId" TEXT;
CREATE UNIQUE INDEX "carts_customerId_key" ON "carts"("customerId");
ALTER TABLE "carts" ADD CONSTRAINT "carts_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "abandoned_cart_recoveries" (
    "id" TEXT NOT NULL,
    "cartId" TEXT NOT NULL,
    "customerId" TEXT,
    "status" "AbandonedCartStatus" NOT NULL DEFAULT 'ABANDONED',
    "abandonedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cartActivityAt" TIMESTAMP(3) NOT NULL,
    "itemCount" INTEGER NOT NULL,
    "cartValue" DECIMAL(12,2) NOT NULL,
    "itemsSnapshot" JSONB NOT NULL,
    "emailsSent" INTEGER NOT NULL DEFAULT 0,
    "lastEmailAt" TIMESTAMP(3),
    "nextEmailAt" TIMESTAMP(3),
    "openedAt" TIMESTAMP(3),
    "disabledAt" TIMESTAMP(3),
    "disabledById" TEXT,
    "closedAt" TIMESTAMP(3),
    "closedReason" TEXT,
    "recoveredAt" TIMESTAMP(3),
    "recoveredOrderId" TEXT,
    "recoveredValue" DECIMAL(12,2),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "abandoned_cart_recoveries_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "abandoned_cart_emails" (
    "id" TEXT NOT NULL,
    "recoveryId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "trigger" TEXT NOT NULL DEFAULT 'auto',
    "status" "RecoveryEmailStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimToken" TEXT,
    "claimedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "lastError" TEXT,
    "providerMessageId" TEXT,
    "tokenHash" TEXT,
    "tokenExpiresAt" TIMESTAMP(3),
    "openedAt" TIMESTAMP(3),
    "redeemedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "abandoned_cart_emails_pkey" PRIMARY KEY ("id")
);

-- Uniqueness = the duplicate guards
CREATE UNIQUE INDEX "abandoned_cart_recoveries_recoveredOrderId_key" ON "abandoned_cart_recoveries"("recoveredOrderId");
CREATE UNIQUE INDEX "abandoned_cart_recoveries_cartId_cartActivityAt_key" ON "abandoned_cart_recoveries"("cartId", "cartActivityAt");
CREATE UNIQUE INDEX "abandoned_cart_emails_tokenHash_key" ON "abandoned_cart_emails"("tokenHash");
CREATE UNIQUE INDEX "abandoned_cart_emails_recoveryId_sequence_key" ON "abandoned_cart_emails"("recoveryId", "sequence");

-- Indexes for the scheduler and the admin list
CREATE INDEX "abandoned_cart_recoveries_status_nextEmailAt_idx" ON "abandoned_cart_recoveries"("status", "nextEmailAt");
CREATE INDEX "abandoned_cart_recoveries_abandonedAt_idx" ON "abandoned_cart_recoveries"("abandonedAt");
CREATE INDEX "abandoned_cart_recoveries_customerId_idx" ON "abandoned_cart_recoveries"("customerId");
CREATE INDEX "abandoned_cart_emails_status_nextAttemptAt_idx" ON "abandoned_cart_emails"("status", "nextAttemptAt");

-- Foreign keys
ALTER TABLE "abandoned_cart_recoveries" ADD CONSTRAINT "abandoned_cart_recoveries_cartId_fkey" FOREIGN KEY ("cartId") REFERENCES "carts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "abandoned_cart_recoveries" ADD CONSTRAINT "abandoned_cart_recoveries_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "abandoned_cart_recoveries" ADD CONSTRAINT "abandoned_cart_recoveries_recoveredOrderId_fkey" FOREIGN KEY ("recoveredOrderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "abandoned_cart_emails" ADD CONSTRAINT "abandoned_cart_emails_recoveryId_fkey" FOREIGN KEY ("recoveryId") REFERENCES "abandoned_cart_recoveries"("id") ON DELETE CASCADE ON UPDATE CASCADE;
