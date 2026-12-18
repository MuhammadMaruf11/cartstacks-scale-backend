-- Approximate IP-based order origin. Additive nullable columns only; existing orders
-- simply have no origin. The raw IP address is never stored (masked form only).
ALTER TABLE "orders" ADD COLUMN "originIpMasked" TEXT;
ALTER TABLE "orders" ADD COLUMN "originCountry" TEXT;
ALTER TABLE "orders" ADD COLUMN "originRegion" TEXT;
ALTER TABLE "orders" ADD COLUMN "originCity" TEXT;
ALTER TABLE "orders" ADD COLUMN "originGeoSource" TEXT;
ALTER TABLE "orders" ADD COLUMN "originGeoAt" TIMESTAMP(3);
