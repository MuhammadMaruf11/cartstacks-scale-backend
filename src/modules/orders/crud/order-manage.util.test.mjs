// PHASE 11EK - change detection of the unified edit. Run: node --import ./scripts/lib/register-ts-resolver.mjs --test <file>
import test from "node:test";
import assert from "node:assert/strict";
import { itemsChanged, changedMoneyFields, changedDetailFields, forbiddenEditFields, priceOverrideFor, summarizeEdit } from "./order-manage.util.ts";

const cur = [
  { productId: "p1", productVariationId: "v1", skuSnapshot: "TS-RED-M", quantity: 2, unitPrice: "450.00" },
  { productId: "p2", productVariationId: "v2", skuSnapshot: "CAP-01", quantity: 1, unitPrice: 300 },
];

test("an unchanged item list is not a change, in any order, with prices as strings or numbers", () => {
  assert.equal(itemsChanged(cur, [{ productVariationId: "v2", quantity: 1, unitPrice: 300 }, { productVariationId: "v1", quantity: 2, unitPrice: 450 }]), false);
  assert.equal(itemsChanged(cur, [{ productVariationId: "v1", quantity: 2 }, { productVariationId: "v2", quantity: 1 }]), false, "omitted price = keep");
  assert.equal(itemsChanged(cur, [{ sku: " ts-red-m ", quantity: 2, unitPrice: 450 }, { sku: "cap-01", quantity: 1 }]), false, "SKU-only lines match the recorded SKU, any letter case");
});

test("quantity, price, added, removed and swapped lines are changes", () => {
  const same = (x) => x.map((l) => ({ productVariationId: l.productVariationId, quantity: l.quantity, unitPrice: Number(l.unitPrice) }));
  assert.equal(itemsChanged(cur, same(cur).map((l, i) => (i ? l : { ...l, quantity: 3 }))), true);
  assert.equal(itemsChanged(cur, same(cur).map((l, i) => (i ? l : { ...l, unitPrice: 450.01 }))), true);
  assert.equal(itemsChanged(cur, same(cur).slice(0, 1)), true);
  assert.equal(itemsChanged(cur, [...same(cur), { productVariationId: "v3", quantity: 1, unitPrice: 1 }]), true);
  assert.equal(itemsChanged(cur, [{ ...same(cur)[0] }, { productVariationId: "v9", quantity: 1, unitPrice: 300 }]), true);
  assert.equal(itemsChanged(cur, [{ quantity: 2 }, { quantity: 1 }]), true, "a line that names nothing never matches");
});

test("money: only really different values count (cents-exact), absent / null are not changes", () => {
  const c = { discountAmount: "100.00", deliveryCharge: 60, platformFee: null };
  assert.deepEqual(changedMoneyFields(c, { discountAmount: 100, deliveryCharge: 60, platformFee: 0 }), {});
  assert.deepEqual(changedMoneyFields(c, {}), {});
  assert.deepEqual(changedMoneyFields(c, { discountAmount: 100.5, platformFee: 20 }), { discountAmount: 100.5, platformFee: 20 });
  assert.deepEqual(changedMoneyFields(c, { deliveryCharge: 0 }), { deliveryCharge: 0 }, "0 is a real value, not 'absent'");
});

test("details: trimmed comparison; blank equals none; only differing keys returned", () => {
  const c = { customerName: "Rahim", customerEmail: null, shippingAddress: "House 1, Dhaka" };
  assert.deepEqual(changedDetailFields(c, { customerName: " Rahim ", customerEmail: "", shippingAddress: "House 1, Dhaka" }, ["customerName", "customerEmail", "shippingAddress"]), {});
  assert.deepEqual(changedDetailFields(c, { customerName: "Karim", customerEmail: "a@b.co" }, ["customerName", "customerEmail", "shippingAddress"]), { customerName: "Karim", customerEmail: "a@b.co" });
  assert.deepEqual(changedDetailFields({ customerEmail: "a@b.co" }, { customerEmail: null }, ["customerEmail"]), { customerEmail: null });
});

test("status / payment status / identity can never be sent to the edit", () => {
  assert.deepEqual(forbiddenEditFields({ status: "SHIPPED", paymentStatus: "PAID", orderNumber: "X", customerName: "A" }).sort(), ["orderNumber", "paymentStatus", "status"]);
  assert.deepEqual(forbiddenEditFields({ total: 5, customerName: "A" }), [], "total is only a cross-check");
  assert.deepEqual(forbiddenEditFields(null), []);
});

test("price override: same price = none, different = override, new line with a price = override", () => {
  assert.equal(priceOverrideFor(cur, { productVariationId: "v1", quantity: 2, unitPrice: 450 }), undefined);
  assert.equal(priceOverrideFor(cur, { productVariationId: "v1", quantity: 2, unitPrice: 400 }), 400);
  assert.equal(priceOverrideFor(cur, { productVariationId: "v1", quantity: 2 }), undefined);
  assert.equal(priceOverrideFor(cur, { productVariationId: "vNEW", quantity: 1, unitPrice: 99 }), 99);
});

test("summary lists names only, sorted, with the platform marker", () => {
  assert.deepEqual(summarizeEdit({ details: ["shippingAddress", "customerName"], items: true, money: ["platformFee"], platform: "CONVERT_TO_WEBSITE" }),
    ["customerName", "items", "platform:convertedToWebsite", "platformFee", "shippingAddress"]);
  assert.deepEqual(summarizeEdit({ details: [], items: false, money: [], platform: "NONE" }), []);
});
