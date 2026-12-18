-- Admin notifications: link + dedupe key (additive, nullable).
ALTER TABLE "admin_notifications" ADD COLUMN "link" TEXT;
ALTER TABLE "admin_notifications" ADD COLUMN "dedupeKey" TEXT;
CREATE UNIQUE INDEX "admin_notifications_dedupeKey_key" ON "admin_notifications"("dedupeKey");

-- Global FAQ questions: a question may now have NO product and NO category (= general store
-- question). Still never both. Existing rows already satisfy the relaxed rule.
ALTER TABLE "questions" DROP CONSTRAINT IF EXISTS "questions_one_target_check";
ALTER TABLE "questions" ADD CONSTRAINT "questions_at_most_one_target_check"
  CHECK (NOT ("productId" IS NOT NULL AND "categoryId" IS NOT NULL));
CREATE INDEX "questions_global_idx" ON "questions"("status", "createdAt") WHERE "productId" IS NULL AND "categoryId" IS NULL;
