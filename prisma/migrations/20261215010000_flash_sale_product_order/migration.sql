-- FLASH SALE PRODUCT ORDER — additive only.
--
--  * NEW table flash_sale_product_positions (flashSaleId, productId, position).
--  * Existing flash sales keep every product link: the implicit "_FlashSaleProducts"
--    join table is NOT modified. Each existing link gets a position, numbered per sale
--    from 0 in exactly the order the storefront used until now (product createdAt
--    newest-first, then id), so nothing visibly reorders on deploy.
--  * Re-runnable backfill (ON CONFLICT DO NOTHING). Nothing is dropped or rewritten.
-- Rollback (before relying on it): DROP TABLE "flash_sale_product_positions";

CREATE TABLE "flash_sale_product_positions" (
    "flashSaleId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "flash_sale_product_positions_pkey" PRIMARY KEY ("flashSaleId","productId")
);

CREATE INDEX "flash_sale_product_positions_flashSaleId_position_idx" ON "flash_sale_product_positions"("flashSaleId", "position");
CREATE INDEX "flash_sale_product_positions_productId_idx" ON "flash_sale_product_positions"("productId");

ALTER TABLE "flash_sale_product_positions" ADD CONSTRAINT "flash_sale_product_positions_flashSaleId_fkey" FOREIGN KEY ("flashSaleId") REFERENCES "flash_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "flash_sale_product_positions" ADD CONSTRAINT "flash_sale_product_positions_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "flash_sale_product_positions" ("flashSaleId", "productId", "position")
SELECT j."A", j."B",
       (ROW_NUMBER() OVER (PARTITION BY j."A" ORDER BY p."createdAt" DESC, p."id" ASC) - 1)::INTEGER
  FROM "_FlashSaleProducts" j
  JOIN "products" p ON p."id" = j."B"
ON CONFLICT DO NOTHING;
