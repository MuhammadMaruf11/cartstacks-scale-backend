-- Implicit many-to-many join table for the new FlashSale.products relation
-- (Prisma's standard convention for an implicit m:n — join table name and
-- A/B column ordering derived from the two model names alphabetically:
-- FlashSale < Product). No existing table is altered; this only adds a new
-- table, so it carries no risk to existing product/inventory/order data.
CREATE TABLE "_FlashSaleProducts" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL
);

CREATE UNIQUE INDEX "_FlashSaleProducts_AB_unique" ON "_FlashSaleProducts"("A", "B");
CREATE INDEX "_FlashSaleProducts_B_index" ON "_FlashSaleProducts"("B");

ALTER TABLE "_FlashSaleProducts" ADD CONSTRAINT "_FlashSaleProducts_A_fkey" FOREIGN KEY ("A") REFERENCES "flash_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "_FlashSaleProducts" ADD CONSTRAINT "_FlashSaleProducts_B_fkey" FOREIGN KEY ("B") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
