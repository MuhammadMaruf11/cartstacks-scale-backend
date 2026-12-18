-- Customer Q&A (product / category) and review images. Additive only: new enums, tables,
-- indexes, foreign keys and permissions. No existing table or row is modified.

CREATE TYPE "QuestionStatus" AS ENUM ('PENDING', 'APPROVED', 'HIDDEN');
CREATE TYPE "ReviewImageStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TABLE "questions" (
    "id" TEXT NOT NULL,
    "productId" TEXT,
    "categoryId" TEXT,
    "question" TEXT NOT NULL,
    "answer" TEXT,
    "askerName" TEXT NOT NULL,
    "askerEmail" TEXT,
    "status" "QuestionStatus" NOT NULL DEFAULT 'PENDING',
    "answeredAt" TIMESTAMP(3),
    "answeredById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "questions_pkey" PRIMARY KEY ("id"),
    -- exactly one target
    CONSTRAINT "questions_one_target_check" CHECK (("productId" IS NULL) <> ("categoryId" IS NULL))
);
CREATE INDEX "questions_productId_status_createdAt_idx" ON "questions"("productId", "status", "createdAt");
CREATE INDEX "questions_categoryId_status_createdAt_idx" ON "questions"("categoryId", "status", "createdAt");
CREATE INDEX "questions_status_createdAt_idx" ON "questions"("status", "createdAt");
ALTER TABLE "questions" ADD CONSTRAINT "questions_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "questions" ADD CONSTRAINT "questions_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "review_images" (
    "id" TEXT NOT NULL,
    "reviewId" TEXT NOT NULL,
    "publicId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "bytes" INTEGER,
    "status" "ReviewImageStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "review_images_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "review_images_reviewId_status_idx" ON "review_images"("reviewId", "status");
CREATE INDEX "review_images_status_createdAt_idx" ON "review_images"("status", "createdAt");
ALTER TABLE "review_images" ADD CONSTRAINT "review_images_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "reviews"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Permissions (idempotent). super-admin + admin get both; staff may view questions.
INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'questions.view',   'Questions', 'questions', 'view',   'View customer questions on products and categories', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'questions.manage', 'Questions', 'questions', 'manage', 'Answer, approve, hide or delete customer questions', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" LIKE 'questions.%'
WHERE (r."slug" = 'super-admin')
   OR (r."slug" = 'admin')
   OR (r."slug" = 'staff' AND p."key" = 'questions.view')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
