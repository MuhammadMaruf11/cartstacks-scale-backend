-- Delivery-zone persistence on Order (see audit report, "Delivery Zone"
-- section): previously only the computed deliveryCharge number was saved,
-- with no way to know which zone a historical order actually used.
ALTER TABLE "orders" ADD COLUMN "deliveryZoneId" TEXT;
ALTER TABLE "orders" ADD COLUMN "deliveryZoneNameSnapshot" TEXT;
ALTER TABLE "orders"
  ADD CONSTRAINT "orders_deliveryZoneId_fkey"
  FOREIGN KEY ("deliveryZoneId") REFERENCES "delivery_charges"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- Campaign snapshot on OrderItem (see audit report, "Campaign Stock Limit"
-- section): required to atomically count how many units have already sold
-- *through a specific campaign*, which is otherwise not derivable from
-- order history at all.
ALTER TABLE "order_items" ADD COLUMN "campaignId" TEXT;
ALTER TABLE "order_items"
  ADD CONSTRAINT "order_items_campaignId_fkey"
  FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "order_items_campaignId_idx" ON "order_items"("campaignId");

-- Optional division/district grouping on DeliveryCharge (see audit report)
-- extends the existing flat zone model for a hierarchical checkout
-- selector, rather than introducing a brand-new administrative-region
-- schema. Nullable — every existing zone is unaffected until an admin
-- fills these in.
ALTER TABLE "delivery_charges" ADD COLUMN "division" TEXT;
ALTER TABLE "delivery_charges" ADD COLUMN "district" TEXT;
CREATE INDEX "delivery_charges_division_district_idx" ON "delivery_charges"("division", "district");
