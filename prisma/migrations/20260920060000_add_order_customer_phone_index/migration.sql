-- Supports the (customerPhone, createdAt-range, status) queries run on
-- every order creation (OrdersService.enforceDuplicateOrderBlock and
-- rejectIfExactDuplicate) -- previously unindexed, forcing a full scan of
-- "orders" on every checkout.
CREATE INDEX "orders_customerPhone_createdAt_idx" ON "orders"("customerPhone", "createdAt");
