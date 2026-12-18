-- SHOP / CATEGORY / BRAND ECOSYSTEM (Prompt 3.2)
--
-- * Shops ("stores") become full storefront identities (cover, banner, SEO,
--   contact, sort order).
-- * New many-to-many links: store_categories and store_brands.
-- * BACKFILL: every existing product<->shop assignment is turned into the
--   matching shop<->category and shop<->brand link, so NO existing product
--   becomes invalid under the new rule ("a product's deepest category and its
--   brand must belong to every Shop it is assigned to") and nothing is lost.
-- Purely additive: no existing column, row or relation is changed or dropped.

-- 1. Shop identity fields -------------------------------------------------------
ALTER TABLE "stores"
  ADD COLUMN "coverImage" TEXT,
  ADD COLUMN "bannerImage" TEXT,
  ADD COLUMN "address" TEXT,
  ADD COLUMN "phone" TEXT,
  ADD COLUMN "email" TEXT,
  ADD COLUMN "seoTitle" TEXT,
  ADD COLUMN "seoDescription" TEXT,
  ADD COLUMN "sortOrder" INTEGER NOT NULL DEFAULT 0;

CREATE INDEX "stores_sortOrder_idx" ON "stores"("sortOrder");

-- 2. Shop <-> Category ------------------------------------------------------------
CREATE TABLE "store_categories" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "store_categories_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "store_categories_storeId_categoryId_key" ON "store_categories"("storeId", "categoryId");
CREATE INDEX "store_categories_categoryId_idx" ON "store_categories"("categoryId");

ALTER TABLE "store_categories" ADD CONSTRAINT "store_categories_storeId_fkey"
  FOREIGN KEY ("storeId") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "store_categories" ADD CONSTRAINT "store_categories_categoryId_fkey"
  FOREIGN KEY ("categoryId") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 3. Shop <-> Brand -----------------------------------------------------------------
CREATE TABLE "store_brands" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "brandId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "store_brands_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "store_brands_storeId_brandId_key" ON "store_brands"("storeId", "brandId");
CREATE INDEX "store_brands_brandId_idx" ON "store_brands"("brandId");

ALTER TABLE "store_brands" ADD CONSTRAINT "store_brands_storeId_fkey"
  FOREIGN KEY ("storeId") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "store_brands" ADD CONSTRAINT "store_brands_brandId_fkey"
  FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 4. Backfill from existing product<->shop assignments ----------------------------
-- A product's DEEPEST assigned category (child > sub > category) must be
-- available in the shop. Linking that node also covers its descendants.
INSERT INTO "store_categories" ("id", "storeId", "categoryId", "createdAt")
SELECT gen_random_uuid()::text, x."storeId", x."categoryId", CURRENT_TIMESTAMP
FROM (
  SELECT DISTINCT ps."storeId" AS "storeId",
         COALESCE(p."childCategoryId", p."subCategoryId", p."categoryId") AS "categoryId"
  FROM "product_stores" ps
  JOIN "products" p ON p."id" = ps."productId"
) x
WHERE x."categoryId" IS NOT NULL
ON CONFLICT ("storeId", "categoryId") DO NOTHING;

INSERT INTO "store_brands" ("id", "storeId", "brandId", "createdAt")
SELECT gen_random_uuid()::text, x."storeId", x."brandId", CURRENT_TIMESTAMP
FROM (
  SELECT DISTINCT ps."storeId" AS "storeId", p."brandId" AS "brandId"
  FROM "product_stores" ps
  JOIN "products" p ON p."id" = ps."productId"
) x
WHERE x."brandId" IS NOT NULL
ON CONFLICT ("storeId", "brandId") DO NOTHING;
