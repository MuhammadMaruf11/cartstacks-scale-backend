-- UNLIMITED CATEGORY TREE (Prompt 3.3)
--
-- The Category table is already a self-referencing tree (parentId) of unlimited
-- depth; only PRODUCT still carried fixed-depth columns (categoryId /
-- subCategoryId / childCategoryId). A product now points at ONE category node
-- at any depth via "categoryId"; its ancestors/descendants come from the tree.
--
-- DATA-PRESERVING: before the two columns are dropped, "categoryId" is set to
-- the product's DEEPEST assigned node (child > sub > category). Nothing is lost —
-- the ancestors that sub/child pointed through are still reachable via parentId.
-- (Shop <-> category links were already backfilled from the deepest node in the
-- 20261010010000 migration, so they stay consistent.)
-- No other table is touched.

UPDATE "products"
SET "categoryId" = COALESCE("childCategoryId", "subCategoryId", "categoryId")
WHERE "childCategoryId" IS NOT NULL OR "subCategoryId" IS NOT NULL;

-- Dropping a column also drops its foreign key and index.
ALTER TABLE "products" DROP COLUMN IF EXISTS "subCategoryId";
ALTER TABLE "products" DROP COLUMN IF EXISTS "childCategoryId";
