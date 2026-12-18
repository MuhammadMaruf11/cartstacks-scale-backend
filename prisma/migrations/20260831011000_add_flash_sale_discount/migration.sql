-- AlterTable: flash sales need a discount amount, matching the existing admin UI
ALTER TABLE "flash_sales" ADD COLUMN     "discountType" "DiscountType" NOT NULL DEFAULT 'PERCENTAGE';
ALTER TABLE "flash_sales" ADD COLUMN     "discountValue" DECIMAL(12,2) NOT NULL DEFAULT 0;
