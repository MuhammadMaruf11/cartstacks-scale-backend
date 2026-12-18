-- Google login: links a Google account (stable `sub` claim) to ONE existing user. ADDITIVE ONLY: one new table.
-- No existing table, column, row or migration is touched. Safe to apply while the application is running.
-- Rollback (manual, loses only the Google links; accounts and password logins are unaffected):
--   DROP TABLE "google_identities";

CREATE TABLE "google_identities" (
  "googleSub" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastLoginAt" TIMESTAMP(3),
  CONSTRAINT "google_identities_pkey" PRIMARY KEY ("googleSub")
);

-- one Google identity per account
CREATE UNIQUE INDEX "google_identities_userId_key" ON "google_identities"("userId");

ALTER TABLE "google_identities" ADD CONSTRAINT "google_identities_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
