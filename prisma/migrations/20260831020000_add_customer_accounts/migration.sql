-- AlterTable: optional phone number for customer accounts
ALTER TABLE "users" ADD COLUMN     "phone" TEXT;

-- AlterTable: optional link from an order to the logged-in customer who
-- placed it (guest checkout keeps working — this stays NULL for those)
ALTER TABLE "orders" ADD COLUMN     "customerId" TEXT;

-- CreateIndex
CREATE INDEX "orders_customerId_idx" ON "orders"("customerId");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
