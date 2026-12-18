// MINI PHASE 06 - tripwire for the SERVER-SIDE rules the storefront product-card purchase flow depends on.
//   node --test src/modules/orders/order-variation-contract.test.mjs
// This reads the source: it does NOT execute OrdersService (that needs the project's jest + Nest/Prisma setup). Behaviour is covered by the
// existing jest specs it points at (orders.service.spec.ts, order-stock*.spec.ts), which run in CI. If someone removes one of these server
// checks, the card's "add the variation the customer chose" flow silently loses its safety net - this test fails first.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const svc = readFileSync("src/modules/orders/orders.service.ts", "utf8");
const spec = readFileSync("src/modules/orders/orders.service.spec.ts", "utf8");
const create = svc.slice(svc.indexOf("async createWithMeta"));

test("order creation: a variation of another product is rejected", () => {
  assert.match(create, /variation\.productId !== product\.id/);
  assert.match(create, /Variation \$\{item\.productVariationId\} not found for this product/);
});
test("order creation: no variation id is accepted ONLY when the product has exactly one variation (else 'Please specify a variation')", () => {
  assert.match(create, /if \(variations\.length !== 1\)/);
  assert.match(create, /Please specify a variation for/);
});
test("order creation: stock is re-checked server-side and unpublished / inactive products are refused", () => {
  assert.match(create, /inventory\.quantity < item\.quantity/);
  assert.match(create, /Insufficient stock for/);
  assert.match(create, /!product\.isActive \|\| !product\.isPublished/);
});
test("order creation: the unit price is resolved on the server (the cart price is never trusted)", () => {
  assert.match(create, /resolveEffectivePrice\(\s*variation,\s*product\.campaigns,\s*product\.flashSales/);
});
test("the existing jest specs that execute those rules are still present", () => {
  assert.match(spec, /variation of another product/);
  assert.match(spec, /insufficient stock/);
  assert.match(spec, /unpublished product/);
});
