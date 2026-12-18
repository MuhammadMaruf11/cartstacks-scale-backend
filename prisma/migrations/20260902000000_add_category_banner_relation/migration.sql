-- Category Banner was storing categoryId as a plain column with no foreign
-- key — the backend code already treated it as a real relation (via
-- Prisma `include`), which would fail at runtime. This adds the missing
-- constraint so the two match.

-- Safety: remove any category banners pointing at a category that no
-- longer exists, since the new FK constraint would otherwise fail to apply.
DELETE FROM "category_banners" cb
WHERE NOT EXISTS (SELECT 1 FROM "categories" c WHERE c.id = cb."categoryId");

-- CreateIndex
CREATE INDEX "category_banners_categoryId_idx" ON "category_banners"("categoryId");

-- AddForeignKey
ALTER TABLE "category_banners" ADD CONSTRAINT "category_banners_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
