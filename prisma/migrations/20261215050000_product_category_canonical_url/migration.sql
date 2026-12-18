-- Optional admin canonical URL override for products and categories. Nullable, additive:
-- existing rows keep NULL (= canonical is the page's own URL, exactly as before).
ALTER TABLE "products" ADD COLUMN "canonicalUrl" TEXT;
ALTER TABLE "categories" ADD COLUMN "canonicalUrl" TEXT;
