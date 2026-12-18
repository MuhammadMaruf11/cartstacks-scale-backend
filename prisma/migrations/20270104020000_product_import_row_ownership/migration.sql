-- PHASE 11B safety correction: ownership proof for CSV-import retry recovery. Additive, nullable, no backfill.
ALTER TABLE "products" ADD COLUMN "importRowId" TEXT;
CREATE INDEX "products_importRowId_idx" ON "products"("importRowId");
