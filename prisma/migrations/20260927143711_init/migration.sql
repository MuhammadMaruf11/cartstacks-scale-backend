-- AlterTable
ALTER TABLE "_FlashSaleProducts" ADD CONSTRAINT "_FlashSaleProducts_AB_pkey" PRIMARY KEY ("A", "B");

-- DropIndex
DROP INDEX "_FlashSaleProducts_AB_unique";
