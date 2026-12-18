-- Client Review Mini Phase 01: tell official FAQ entries apart from customer-submitted questions.
-- ADDITIVE ONLY: no column is dropped or retyped and no row is deleted.

-- 1. Who wrote the entry (set by the server, never by a request body).
CREATE TYPE "QuestionSource" AS ENUM ('ADMIN_FAQ', 'CUSTOMER');

ALTER TABLE "questions" ADD COLUMN "source" "QuestionSource" NOT NULL DEFAULT 'CUSTOMER';
-- The signed-in customer who asked (guests stay NULL). Deleting the user keeps the question text (SET NULL).
ALTER TABLE "questions" ADD COLUMN "askerUserId" TEXT;

-- 2. Backfill. Before this migration the admin "Add FAQ" action stored the display name 'Bikubuy Team' and an answer
--    in the SAME request, so such a row has answeredAt within a moment of createdAt. A shopper's question is only
--    answered later. Requiring BOTH (the exact name AND answered within 60 s of creation) keeps a customer who typed
--    that name from being promoted to "official FAQ". Anything that does not match stays CUSTOMER (the safe default:
--    it is shown as a customer question, never as an official FAQ). Review with docs/CR01-questions-source.md.
UPDATE "questions"
SET "source" = 'ADMIN_FAQ'
WHERE "askerName" = 'Bikubuy Team'
  AND "askerEmail" IS NULL
  AND "answer" IS NOT NULL
  AND "answeredAt" IS NOT NULL
  AND "answeredAt" - "createdAt" BETWEEN INTERVAL '-60 seconds' AND INTERVAL '60 seconds';

-- 3. Constraints and indexes.
ALTER TABLE "questions"
  ADD CONSTRAINT "questions_askerUserId_fkey"
  FOREIGN KEY ("askerUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "questions_productId_source_status_createdAt_idx" ON "questions"("productId", "source", "status", "createdAt");
CREATE INDEX "questions_askerUserId_idx" ON "questions"("askerUserId");
