-- REVIEWS & WISHLIST (Prompt 5–6)
--
-- Purely additive: two NEW tables plus two NEW RBAC permission rows. No
-- existing table/column/row is altered, so the migration is safe on a live
-- database and the previous backend build keeps working (rollback-safe).
--
-- * reviews        — one review per (customer, product); rating 1..5 enforced
--                    by a CHECK constraint as well as the API.
-- * wishlist_items — one row per (customer, product).
-- * permissions    — reviews.view / reviews.moderate (idempotent; mirrors the
--                    Media Center permissions migration and permission-catalog.ts).

CREATE TABLE "reviews" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "orderId" TEXT,
    "rating" INTEGER NOT NULL,
    "title" TEXT,
    "comment" TEXT,
    "reviewerName" TEXT NOT NULL,
    "isVisible" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reviews_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "reviews_rating_range" CHECK ("rating" BETWEEN 1 AND 5)
);

CREATE TABLE "wishlist_items" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wishlist_items_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "reviews_customerId_productId_key" ON "reviews"("customerId", "productId");
CREATE INDEX "reviews_productId_isVisible_createdAt_idx" ON "reviews"("productId", "isVisible", "createdAt");
CREATE INDEX "reviews_customerId_createdAt_idx" ON "reviews"("customerId", "createdAt");

CREATE UNIQUE INDEX "wishlist_items_customerId_productId_key" ON "wishlist_items"("customerId", "productId");
CREATE INDEX "wishlist_items_customerId_createdAt_idx" ON "wishlist_items"("customerId", "createdAt");
CREATE INDEX "wishlist_items_productId_idx" ON "wishlist_items"("productId");

ALTER TABLE "reviews" ADD CONSTRAINT "reviews_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "wishlist_items" ADD CONSTRAINT "wishlist_items_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "wishlist_items" ADD CONSTRAINT "wishlist_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Moderation permissions (defaults: super-admin + admin get both, staff may view).
INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'reviews.view',     'Reviews', 'reviews', 'view',     'View customer product reviews', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'reviews.moderate', 'Reviews', 'reviews', 'moderate', 'Hide, show or delete customer reviews', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" LIKE 'reviews.%'
WHERE (r."slug" = 'super-admin')
   OR (r."slug" = 'admin')
   OR (r."slug" = 'staff' AND p."key" = 'reviews.view')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
