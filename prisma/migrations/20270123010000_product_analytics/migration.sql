-- MINI PHASE 14A: product analytics foundation. ADDITIVE ONLY: one enum, one new table, three new indexes on it, one new
-- index on order_items, and one permission row with role grants. No existing table, column, constraint or row is altered or
-- deleted. Idempotent (safe to re-run).
--
-- Permission: product_analytics.view is granted to the Super Admin and Admin roles only. Staff do NOT get it by default
-- (it exposes business performance figures). It contains no customer data.

DO $$ BEGIN
  CREATE TYPE "ProductEventType" AS ENUM ('VIEW', 'CLICK', 'ADD_TO_CART');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "product_analytics_events" (
  "id" TEXT NOT NULL,
  "productId" TEXT NOT NULL,
  "productVariationId" TEXT,
  "eventType" "ProductEventType" NOT NULL,
  "sessionId" VARCHAR(128) NOT NULL,
  "dedupeKey" VARCHAR(64) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "product_analytics_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "product_analytics_events_dedupeKey_key" ON "product_analytics_events"("dedupeKey");
CREATE INDEX IF NOT EXISTS "product_analytics_events_productId_eventType_createdAt_idx" ON "product_analytics_events"("productId", "eventType", "createdAt");
CREATE INDEX IF NOT EXISTS "product_analytics_events_productVariationId_eventType_createdAt_idx" ON "product_analytics_events"("productVariationId", "eventType", "createdAt");
CREATE INDEX IF NOT EXISTS "product_analytics_events_createdAt_idx" ON "product_analytics_events"("createdAt");

DO $$ BEGIN
  ALTER TABLE "product_analytics_events" ADD CONSTRAINT "product_analytics_events_productId_fkey"
    FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "product_analytics_events" ADD CONSTRAINT "product_analytics_events_productVariationId_fkey"
    FOREIGN KEY ("productVariationId") REFERENCES "product_variations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Covers the per-product "orders containing the product" aggregation (join key included, so no extra heap lookup for the join).
CREATE INDEX IF NOT EXISTS "order_items_productId_orderId_idx" ON "order_items"("productId", "orderId");

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'product_analytics.view', 'Product Analytics', 'product_analytics', 'view', 'View per-product analytics (views, add-to-cart, incomplete orders, orders). Aggregated counts only, no customer data. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" = 'product_analytics.view'
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
