-- DYNAMIC ATTRIBUTE & VARIATION ENGINE (Prompt 3)
--
-- !! DESTRUCTIVE FOR DEMO DATA — READ BEFORE APPLYING !!
-- This replaces the hardcoded Color / Size / Unit variation columns and the old
-- free-text `attributes.values` list with a normalized attribute engine.
-- It is written for the demo database, which may be reset/reseeded before V1:
--   * `colors`, `sizes`, `units` tables and the `colorId`/`sizeId`/`unitId`
--     columns on `product_variations` are DROPPED (their data is not carried over).
--   * The old `attributes` table (a name + text[] of values, never linked to any
--     product) is DROPPED and recreated with the new structure.
--   * Variations, inventory, orders, order items, carts and purchases are NOT
--     touched — IDs and relationships stay intact. Existing variations simply
--     lose their color/size/unit labels and have no attribute values until the
--     products are re-saved (or the DB is reseeded: `npx prisma migrate reset`).
--
-- Recommended for the demo environment:  npx prisma migrate reset   (re-runs
-- every migration and `prisma/seed.ts`, which now seeds the new engine).

-- 1. Retire the hardcoded variation dimensions --------------------------------
ALTER TABLE "product_variations" DROP COLUMN IF EXISTS "colorId";
ALTER TABLE "product_variations" DROP COLUMN IF EXISTS "sizeId";
ALTER TABLE "product_variations" DROP COLUMN IF EXISTS "unitId";

DROP TABLE IF EXISTS "colors";
DROP TABLE IF EXISTS "sizes";
DROP TABLE IF EXISTS "units";
DROP TYPE IF EXISTS "ColorStatus";

-- 2. Old free-text attributes (recreated below) ---------------------------------
DROP TABLE IF EXISTS "attributes" CASCADE;

-- 3. Enums -----------------------------------------------------------------------
CREATE TYPE "AttributeInputType" AS ENUM (
  'SHORT_TEXT', 'LONG_TEXT', 'NUMBER', 'DECIMAL', 'SELECT', 'MULTI_SELECT',
  'RADIO', 'CHECKBOX', 'DATE', 'COLOR', 'SWATCH', 'RANGE', 'MEASUREMENT', 'FILE'
);
CREATE TYPE "AttributeUsage" AS ENUM ('VARIATION', 'SPECIFICATION');

-- 4. Attribute groups -------------------------------------------------------------
ALTER TABLE "attribute_categories" ADD COLUMN "description" TEXT;

-- 5. Attributes -------------------------------------------------------------------
CREATE TABLE "attributes" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "inputType" "AttributeInputType" NOT NULL,
    "usage" "AttributeUsage" NOT NULL DEFAULT 'SPECIFICATION',
    "isRequired" BOOLEAN NOT NULL DEFAULT false,
    "placeholder" TEXT,
    "helpText" TEXT,
    "defaultValue" JSONB,
    "config" JSONB NOT NULL DEFAULT '{}',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "attributeCategoryId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attributes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "attributes_code_key" ON "attributes"("code");
CREATE INDEX "attributes_attributeCategoryId_idx" ON "attributes"("attributeCategoryId");
CREATE INDEX "attributes_name_idx" ON "attributes"("name");
CREATE INDEX "attributes_usage_idx" ON "attributes"("usage");
CREATE INDEX "attributes_isActive_idx" ON "attributes"("isActive");

ALTER TABLE "attributes" ADD CONSTRAINT "attributes_attributeCategoryId_fkey"
  FOREIGN KEY ("attributeCategoryId") REFERENCES "attribute_categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 6. Attribute options -----------------------------------------------------------
CREATE TABLE "attribute_options" (
    "id" TEXT NOT NULL,
    "attributeId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "colorHex" TEXT,
    "imageUrl" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attribute_options_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "attribute_options_attributeId_value_key" ON "attribute_options"("attributeId", "value");
CREATE INDEX "attribute_options_attributeId_idx" ON "attribute_options"("attributeId");

ALTER TABLE "attribute_options" ADD CONSTRAINT "attribute_options_attributeId_fkey"
  FOREIGN KEY ("attributeId") REFERENCES "attributes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 7. Product <-> attribute selection ------------------------------------------------
CREATE TABLE "product_attributes" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "attributeId" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_attributes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "product_attributes_productId_attributeId_key" ON "product_attributes"("productId", "attributeId");
CREATE INDEX "product_attributes_attributeId_idx" ON "product_attributes"("attributeId");

ALTER TABLE "product_attributes" ADD CONSTRAINT "product_attributes_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "product_attributes" ADD CONSTRAINT "product_attributes_attributeId_fkey"
  FOREIGN KEY ("attributeId") REFERENCES "attributes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 8. Specification values ------------------------------------------------------------
CREATE TABLE "product_attribute_values" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "attributeId" TEXT NOT NULL,
    "optionId" TEXT,
    "value" JSONB,
    "valueKey" TEXT NOT NULL,

    CONSTRAINT "product_attribute_values_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "product_attribute_values_productId_attributeId_valueKey_key"
  ON "product_attribute_values"("productId", "attributeId", "valueKey");
CREATE INDEX "product_attribute_values_attributeId_idx" ON "product_attribute_values"("attributeId");
CREATE INDEX "product_attribute_values_optionId_idx" ON "product_attribute_values"("optionId");

ALTER TABLE "product_attribute_values" ADD CONSTRAINT "product_attribute_values_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "product_attribute_values" ADD CONSTRAINT "product_attribute_values_attributeId_fkey"
  FOREIGN KEY ("attributeId") REFERENCES "attributes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "product_attribute_values" ADD CONSTRAINT "product_attribute_values_optionId_fkey"
  FOREIGN KEY ("optionId") REFERENCES "attribute_options"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 9. Variation attribute values + combination identity ----------------------------------
ALTER TABLE "product_variations" ADD COLUMN "combinationKey" TEXT;
CREATE UNIQUE INDEX "product_variations_productId_combinationKey_key"
  ON "product_variations"("productId", "combinationKey");

CREATE TABLE "product_variation_attribute_values" (
    "id" TEXT NOT NULL,
    "variationId" TEXT NOT NULL,
    "attributeId" TEXT NOT NULL,
    "optionId" TEXT,
    "customValue" TEXT,
    "valueKey" TEXT NOT NULL,

    CONSTRAINT "product_variation_attribute_values_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "product_variation_attribute_values_variationId_attributeId_key"
  ON "product_variation_attribute_values"("variationId", "attributeId");
CREATE INDEX "product_variation_attribute_values_variationId_idx" ON "product_variation_attribute_values"("variationId");
CREATE INDEX "product_variation_attribute_values_attributeId_idx" ON "product_variation_attribute_values"("attributeId");
CREATE INDEX "product_variation_attribute_values_optionId_idx" ON "product_variation_attribute_values"("optionId");

ALTER TABLE "product_variation_attribute_values" ADD CONSTRAINT "product_variation_attribute_values_variationId_fkey"
  FOREIGN KEY ("variationId") REFERENCES "product_variations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "product_variation_attribute_values" ADD CONSTRAINT "product_variation_attribute_values_attributeId_fkey"
  FOREIGN KEY ("attributeId") REFERENCES "attributes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "product_variation_attribute_values" ADD CONSTRAINT "product_variation_attribute_values_optionId_fkey"
  FOREIGN KEY ("optionId") REFERENCES "attribute_options"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
