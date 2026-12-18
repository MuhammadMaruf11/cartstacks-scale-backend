-- Phase 11A — READ-ONLY pre-deployment audit of product / variation SKU conflicts.
-- Run against a copy or the live DB with a read-only role:
--   psql "$DATABASE_URL" -f scripts/audit-sku-conflicts.sql
-- Nothing here modifies data. Every query should return 0 rows; any row is a
-- legacy conflict to resolve manually (rename one SKU) — the application never
-- rewrites SKUs for you. Legacy conflicts do NOT block unrelated product edits;
-- only NEW or CHANGED SKUs are validated.

-- 1. Parent SKU that is also a variation SKU (cross-table clash, case-insensitive).
SELECT 'parent=variation' AS issue, p.id AS product_id, p.name, p.sku AS parent_sku,
       v.id AS variation_id, v."productId" AS variation_product_id, v.sku AS variation_sku
FROM products p
JOIN product_variations v ON lower(btrim(v.sku)) = lower(btrim(p.sku))
WHERE p.sku IS NOT NULL AND btrim(p.sku) <> '';

-- 2. Case/whitespace-only duplicates between variations (the UNIQUE index is case-sensitive).
SELECT 'variation case-dup' AS issue, lower(btrim(sku)) AS sku_key, count(*) AS n, array_agg(id) AS variation_ids
FROM product_variations
WHERE sku IS NOT NULL AND btrim(sku) <> ''
GROUP BY lower(btrim(sku)) HAVING count(*) > 1;

-- 3. Case/whitespace-only duplicates between parent products.
SELECT 'product case-dup' AS issue, lower(btrim(sku)) AS sku_key, count(*) AS n, array_agg(id) AS product_ids
FROM products
WHERE sku IS NOT NULL AND btrim(sku) <> ''
GROUP BY lower(btrim(sku)) HAVING count(*) > 1;

-- 4. Empty-string SKUs (should be NULL; at most one '' can exist because of the UNIQUE index).
SELECT 'empty-string sku' AS issue, 'products' AS tbl, id FROM products WHERE sku = ''
UNION ALL
SELECT 'empty-string sku', 'product_variations', id FROM product_variations WHERE sku = '';
