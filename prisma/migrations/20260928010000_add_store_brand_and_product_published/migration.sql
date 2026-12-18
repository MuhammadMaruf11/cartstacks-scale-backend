-- PRODUCT & CATALOG PHASE
-- Purely additive: no existing column/table/enum is altered or dropped.

-- Draft/Published (section C1) — defaults to true so every pre-existing
-- product keeps its current public visibility the moment this runs; see
-- the column's comment in schema.prisma for the full reasoning.
ALTER TABLE "products" ADD COLUMN "isPublished" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "products" ADD COLUMN "brandId" TEXT;

CREATE INDEX "products_isPublished_idx" ON "products"("isPublished");
CREATE INDEX "products_brandId_idx" ON "products"("brandId");

-- Brand (section C3)
CREATE TABLE "brands" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "logo" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brands_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "brands_name_key" ON "brands"("name");
CREATE UNIQUE INDEX "brands_slug_key" ON "brands"("slug");
CREATE INDEX "brands_isActive_idx" ON "brands"("isActive");

ALTER TABLE "products" ADD CONSTRAINT "products_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Store == Shop / Branch / Business Outlet (section C3 + the explicit
-- domain clarification this was built from). NOT a warehouse/storage
-- location — carries no quantity/stock of its own; Inventory.quantity
-- remains the sole authoritative stock figure regardless of which shop(s)
-- a product belongs to.
CREATE TABLE "stores" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "logo" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stores_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "stores_name_key" ON "stores"("name");
CREATE UNIQUE INDEX "stores_slug_key" ON "stores"("slug");
CREATE INDEX "stores_isActive_idx" ON "stores"("isActive");

-- A product may be sold through more than one shop/branch — explicit join
-- table (matching the RbacUserRole/RbacRolePermission pattern already used
-- in this schema) rather than an implicit many-to-many, so this relation
-- can carry extra fields later (e.g. a per-store price override) without
-- another migration.
CREATE TABLE "product_stores" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_stores_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "product_stores_productId_storeId_key" ON "product_stores"("productId", "storeId");
CREATE INDEX "product_stores_storeId_idx" ON "product_stores"("storeId");
ALTER TABLE "product_stores" ADD CONSTRAINT "product_stores_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "product_stores" ADD CONSTRAINT "product_stores_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;
