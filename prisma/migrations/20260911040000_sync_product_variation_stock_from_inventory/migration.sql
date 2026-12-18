-- Corrective, data-only migration. No column is added, dropped, or
-- altered here — see the two migrations this follows,
-- `20260908025220_remove_stock_from_product_variation` and
-- `20260909122704_add_stock_back_to_product_variation`, which are left
-- untouched on the assumption they may already be applied to a real
-- database (per the "never rewrite an already-applied migration" rule).
--
-- Context: ProductVariation.stock and Inventory.quantity have coexisted
-- since the very first migration. Inventory.quantity has always been kept
-- correctly up to date by order creation, purchases, cancellations/returns,
-- and manual stock adjustments (see OrdersService / InventoryService).
-- ProductVariation.stock, by contrast, was only ever written at
-- variation-create/update time from whatever value the admin form
-- submitted — so any variation edited without also knowing about a
-- since-elapsed order or adjustment could leave `stock` holding a stale
-- number while `quantity` moved on. The application no longer treats
-- `stock` as authoritative or writes real values into it (see
-- ProductsService.update() / withEffectiveStock()), but the column itself
-- is intentionally kept rather than dropped, so this backfills every
-- existing row to match its authoritative Inventory.quantity, removing the
-- drift rather than leaving stale figures sitting in the column.
UPDATE "product_variations" AS pv
SET "stock" = i."quantity"
FROM "inventory" AS i
WHERE i."productVariationId" = pv."id"
  AND pv."stock" IS DISTINCT FROM i."quantity";
