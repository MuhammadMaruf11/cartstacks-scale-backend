-- BRAND & SHOP ECOSYSTEM (Prompt 4.0)
--
-- Purely additive: only NEW, NULLABLE (or defaulted) columns are added. No
-- existing column, index, constraint or row is changed, so every existing
-- brand / shop / product / inventory record keeps working unchanged and the
-- migration is safe to run on a live database (no table rewrite beyond the
-- metadata-only ADD COLUMN for nullable / constant-default columns).
--
-- * brands: SEO title / description / keywords / social image / canonical
--   override (the shop table already had seoTitle + seoDescription).
-- * stores: SEO keywords / social image / canonical override.
-- Open Graph + Twitter cards are derived from these on the storefront; there
-- are deliberately no separate "og*" / "twitter*" columns.

ALTER TABLE "brands"
  ADD COLUMN "seoTitle" TEXT,
  ADD COLUMN "seoDescription" TEXT,
  ADD COLUMN "seoKeywords" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "seoImage" TEXT,
  ADD COLUMN "canonicalUrl" TEXT;

ALTER TABLE "stores"
  ADD COLUMN "seoKeywords" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "seoImage" TEXT,
  ADD COLUMN "canonicalUrl" TEXT;
