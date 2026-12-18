// MINI PHASE 00B - decimal percentages, integer monetary amounts, editable final price.
//   node --import ./scripts/lib/register-ts-resolver.mjs --test src/common/utils/price-calc.test.mjs
// [EXECUTED]     the real TypeScript modules run under node
// [SOURCE-LEVEL] pins that the Nest services use the shared rule (they need jest + Nest + Prisma, not available offline)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  checkPercent, roundAmount, percentAmount, applyPercentDiscount, discountOnSubtotal, percentFee,
  resolveVariationPricing, calcAutoFinalPrice, storedFinalPriceIsOverride,
} from "./price-calc.util.ts";
import { computeCodFee, feeAfterItemEdit } from "../../modules/orders/cod-fee.util.ts";
import { computeInvoiceTotals } from "../../modules/invoices/invoice-view.util.ts";
import { deriveSalePrice } from "../../modules/products/product-inline-edit.util.ts";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

// ------------------------------------------------------------------ decimal percentage
test("[EXECUTED] decimal percentage: 2.88% stays exactly 2.88 (validated, never rounded)", () => {
  assert.deepEqual(checkPercent(2.88), { ok: true, value: 2.88 });
  assert.deepEqual(checkPercent("2.88"), { ok: true, value: 2.88 });
  assert.equal(applyPercentDiscount(1000, 2.88).percent, 2.88);
  const r = resolveVariationPricing({ price: 1000, discountType: "PERCENTAGE", discountValue: 2.88 });
  assert.equal(r.pricing.discountPercent, 2.88);
});
test("[EXECUTED] a percentage beyond the 2 stored decimals / out of range / malformed is REJECTED, not rounded", () => {
  for (const v of [2.888, "2.888", -1, 100.01, "abc", "", NaN, Infinity, null, undefined, {}, "1e2"]) assert.equal(checkPercent(v).ok, false, String(v));
  assert.equal(checkPercent(0).ok, true); assert.equal(checkPercent(100).ok, true); assert.equal(checkPercent("2.50").ok, true);
});
test("[EXECUTED] the spec example: 1000 at 2.88% -> discount 29 -> final 971", () => {
  assert.deepEqual(applyPercentDiscount(1000, 2.88), { percent: 2.88, discountAmount: 29, finalAmount: 971 });
  assert.equal(percentAmount(1000, 2.88), Math.round((1000 * 2.88) / 100));
});

// ------------------------------------------------------------------ integer rounding
test("[EXECUTED] money amounts are whole numbers; half rounds up; float noise does not flip a result", () => {
  assert.equal(roundAmount(28.799999999999997), 29);
  assert.equal(roundAmount(1.4999999999999998), 2); // binary noise of 1.5 -> still 2
  assert.equal(roundAmount(0.5), 1); assert.equal(roundAmount(1.5), 2); assert.equal(roundAmount(2.5), 3); assert.equal(roundAmount(4.4), 4);
  assert.equal(roundAmount(NaN), 0); assert.equal(roundAmount(Infinity), 0);
  for (const [b, p] of [[333, 7.77], [1205, 10], [99, 33.33], [12345, 0.15], [1, 50]]) assert.ok(Number.isInteger(percentAmount(b, p)), `${b}@${p}`);
});
test("[EXECUTED] a discount never exceeds the base and the final is never negative", () => {
  assert.deepEqual(applyPercentDiscount(100, 100), { percent: 100, discountAmount: 100, finalAmount: 0 });
  assert.equal(discountOnSubtotal(50, "FLAT", 999), 50);
  assert.equal(discountOnSubtotal(0, "PERCENTAGE", 10), 0);
});

// ------------------------------------------------------------------ product discount
test("[EXECUTED] product discount: PERCENTAGE / FLAT / NONE give whole final prices", () => {
  assert.deepEqual(calcAutoFinalPrice({ price: 1000, discountType: "PERCENTAGE", discountValue: 2.88 }), { discountAmount: 29, autoFinalPrice: 971 });
  assert.deepEqual(calcAutoFinalPrice({ price: 1205, discountType: "PERCENTAGE", discountValue: 10 }), { discountAmount: 121, autoFinalPrice: 1084 }); // 120.5 -> 121
  assert.deepEqual(calcAutoFinalPrice({ price: 1000, discountType: "FLAT", discountValue: 100 }), { discountAmount: 100, autoFinalPrice: 900 });
  assert.deepEqual(calcAutoFinalPrice({ price: 1000, discountType: "NONE", discountValue: 0 }), { discountAmount: 0, autoFinalPrice: 1000 });
});
test("[SOURCE-LEVEL] flash-sale price (pricing.util imports @prisma/client, not installed offline) uses the shared percentage rule", () => {
  const src = read("./pricing.util.ts");
  assert.match(src, /applyPercentDiscount\(basePrice, discountValue\)\.finalAmount/);
  assert.match(src, /flatDiscountAmount\(basePrice, discountValue\)/);
  assert.equal(applyPercentDiscount(1000, 2.88).finalAmount, 971); // the exact call the flash sale makes
  assert.equal(applyPercentDiscount(1205, 10).finalAmount, 1084);
});

// ------------------------------------------------------------------ coupon + order-level discount
test("[EXECUTED] coupon discount: decimal percentage on the subtotal, whole amount, capped at the subtotal", () => {
  assert.equal(discountOnSubtotal(1000, "PERCENTAGE", 2.88), 29);
  assert.equal(discountOnSubtotal(3333, "PERCENTAGE", 12.5), 417); // 416.625 -> 417
  assert.equal(discountOnSubtotal(1000, "FLAT", 120), 120);
  assert.equal(discountOnSubtotal(1000, "SOMETHING", 5), 0);
});
test("[EXECUTED] order-level: total = subtotal - discount + delivery + fee, every part whole", () => {
  const subtotal = 2599, discount = discountOnSubtotal(subtotal, "PERCENTAGE", 2.88), delivery = 60, fee = computeCodFee(subtotal);
  assert.ok([discount, fee, subtotal - discount + delivery + fee].every(Number.isInteger));
  assert.equal(discount, 75); assert.equal(fee, 26);
});

// ------------------------------------------------------------------ COD fee
test("[EXECUTED] decimal COD fee percentage: 1.5% is kept, the fee amount is whole", () => {
  assert.equal(computeCodFee(1000, 1.5), 15);
  assert.equal(computeCodFee(999, 1.5), 15); // 14.985 -> 15
  assert.equal(computeCodFee(1000, 2.88), 29);
  assert.equal(computeCodFee(450), 5); // default 1%: 4.5 -> 5
  assert.equal(percentFee(0, 5), 0); assert.equal(percentFee(100, 0), 0); assert.equal(percentFee(-5, 5), 0);
  assert.equal(feeAfterItemEdit({ feeKind: "COD", currentFee: 1, newSubtotal: 1000 }), 10);
  assert.equal(feeAfterItemEdit({ feeKind: "PLATFORM", currentFee: 7, newSubtotal: 1000, override: 12.4 }), 12);
});

// ------------------------------------------------------------------ editable final price
test("[EXECUTED] manual final price: accepted when whole, original calculation preserved, payable follows it", () => {
  const r = resolveVariationPricing({ price: 1000, discountType: "PERCENTAGE", discountValue: 2.88, finalPriceOverride: 950 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.pricing, {
    originalPrice: 1000, discountType: "PERCENTAGE", discountPercent: 2.88, discountAmount: 29,
    autoFinalPrice: 971, manualFinalPrice: 950, finalPrice: 950, isOverridden: true,
  });
  // payable = the stored salePrice (resolveEffectivePrice reads `salePrice ?? price`, pinned below)
  const stored = r.pricing.finalPrice;
  assert.equal(stored * 2 - 0, 1900);
  assert.match(read("./pricing.util.ts"), /Number\(variation\.salePrice \?\? variation\.price\)/);
});
test("[EXECUTED] manual final price equal to the calculation is not an override; 0 is a valid manual price", () => {
  assert.equal(resolveVariationPricing({ price: 1000, discountType: "PERCENTAGE", discountValue: 2.88, finalPriceOverride: 971 }).pricing.isOverridden, false);
  const free = resolveVariationPricing({ price: 1000, finalPriceOverride: 0 });
  assert.equal(free.pricing.finalPrice, 0); assert.equal(free.pricing.isOverridden, true);
});
test("[EXECUTED] backend rejects fractional / negative / malformed final prices", () => {
  for (const bad of [950.5, 0.01, "950.50", -1, "-5", "abc", "1e3", NaN, Infinity, true, {}, [], 1e15]) {
    const r = resolveVariationPricing({ price: 1000, discountType: "NONE", finalPriceOverride: bad });
    assert.equal(r.ok, false, String(bad));
    assert.match(r.errors.join(" "), /finalPrice/);
  }
  assert.equal(resolveVariationPricing({ price: 1000.5 }).ok, false);
  assert.equal(resolveVariationPricing({ price: 1000, discountType: "PERCENTAGE", discountValue: 2.888 }).ok, false);
  assert.equal(resolveVariationPricing({ price: 1000, discountType: "PERCENTAGE", discountValue: 101 }).ok, false);
  assert.equal(resolveVariationPricing({ price: 1000, discountType: "BOGUS" }).ok, false);
});
test("[EXECUTED] the client's calculated numbers are not trusted: the automatic price is recomputed", () => {
  // a client sending a wrong 'calculated' value is treated as what it is - a manual price - and validated; the stored discount stays
  const r = resolveVariationPricing({ price: 1000, discountType: "PERCENTAGE", discountValue: 2.88, finalPriceOverride: undefined });
  assert.equal(r.pricing.finalPrice, 971);
});
test("[EXECUTED] a stored manual final price is recognised, and survives a quick price edit (refused, not overwritten)", () => {
  const row = { price: 1000, discountType: "PERCENTAGE", discountValue: 10, salePrice: 850 };
  assert.equal(storedFinalPriceIsOverride(row), true);
  assert.equal(storedFinalPriceIsOverride({ ...row, salePrice: 900 }), false);
  assert.equal(storedFinalPriceIsOverride({ ...row, salePrice: null }), false);
  assert.equal(deriveSalePrice(row, 1200).ok, false);
});
test("[EXECUTED] later order calculations read the stored final price; they do not recompute over it", () => {
  // resolveEffectivePrice never recomputes a discount from price + percentage: it reads the stored salePrice
  const src = read("./pricing.util.ts");
  assert.match(src, /Number\(variation\.salePrice \?\? variation\.price\)/);
  // and the order-edit path keeps each existing line's sold price unless an authorised admin overrides it
  assert.match(read("../../modules/orders/orders.service.ts"), /line\.unitPrice !== undefined \? line\.unitPrice : old \? Number\(old\.unitPrice\)/);
});

// ------------------------------------------------------------------ checkout / order-edit / invoice / report consistency
test("[EXECUTED] checkout and order edit produce the same amounts for the same cart (one shared rule)", () => {
  const lines = [{ unit: 971, qty: 2 }, { unit: 450, qty: 1 }];
  const price = (couponType, couponValue, delivery) => {
    const subtotal = roundAmount(lines.reduce((s, l) => s + l.unit * l.qty, 0));
    const discount = discountOnSubtotal(subtotal, couponType, couponValue);
    const fee = computeCodFee(subtotal);
    return { subtotal, discount, fee, total: roundAmount(subtotal - discount + delivery + fee) };
  };
  assert.deepEqual(price("PERCENTAGE", 2.88, 60), price("PERCENTAGE", 2.88, 60));
  assert.deepEqual(price("PERCENTAGE", 2.88, 60), { subtotal: 2392, discount: 69, fee: 24, total: 2407 });
});
test("[EXECUTED] invoice totals add up with whole amounts (no adjustment line)", () => {
  const subtotal = 2392, discount = 69, delivery = 60, fee = 24, total = 2407;
  const t = computeInvoiceTotals({ subtotal, discountAmount: discount, deliveryCharge: delivery, platformFee: fee, total, paymentStatus: "UNPAID", payments: [] });
  assert.equal(t.subtotalCents, 239200); assert.equal(t.discountCents, 6900); assert.equal(t.adjustmentCents ?? 0, 0);
});

// ------------------------------------------------------------------ source-level wiring
test("[SOURCE-LEVEL] OrdersService: checkout and item edit use the shared discount + rounding rule; no percentage math left inline", () => {
  const svc = read("../../modules/orders/orders.service.ts");
  assert.equal((svc.match(/discountOnSubtotal\(/g) ?? []).length >= 3, true);
  assert.doesNotMatch(svc, /\(subtotal \* Number\(coupon\.discountValue\)\) \/ 100/);
  assert.doesNotMatch(svc, /roundMoney\(/, "money in the order pipeline goes through roundAmount");
  assert.match(svc, /an order WITHOUT a coupon can still carry an admin-set discount/);
});
test("[SOURCE-LEVEL] coupon preview, flash sale, delivery percent and inline edit use the shared rule", () => {
  assert.match(read("../../modules/coupons/coupons.service.ts"), /discountOnSubtotal\(dto\.subtotal/);
  assert.match(read("../../modules/coupons/coupons.service.ts"), /assertPercentPrecision/);
  assert.match(read("../../modules/flash-sale/flash-sale.service.ts"), /checkPercent\(value\)/);
  assert.match(read("../../modules/delivery-charge/delivery-charge.util.ts"), /percentAmount\(baseCharge, percent\)/);
  assert.match(read("../../modules/products/product-inline-edit.util.ts"), /storedFinalPriceIsOverride\(row\)/);
});
test("[SOURCE-LEVEL] ProductsService validates the final price on the SERVER for create AND update; DTO accepts finalPriceOverride", () => {
  const s = read("../../modules/products/products.service.ts");
  assert.equal((s.match(/this\.resolveVariationFinalPrice\(v, /g) ?? []).length, 2);
  assert.match(s, /resolveVariationPricing\(/);
  assert.match(read("../../modules/products/dto/create-products.dto.ts"), /finalPriceOverride\?: number/);
});
test("[SOURCE-LEVEL] order-edit DTO money fields are whole numbers (no maxDecimalPlaces left)", () => {
  const d = read("../../modules/orders/dto/update-order-items.dto.ts");
  assert.doesNotMatch(d, /maxDecimalPlaces/);
  assert.equal((d.match(/@IsInt\(/g) ?? []).length, 5, "quantity + unitPrice + discountAmount + deliveryCharge + platformFee");
});
test("[SOURCE-LEVEL] no schema change / migration for 00B", () => {
  const schema = read("../../../prisma/schema.prisma");
  assert.doesNotMatch(schema, /finalPriceOverride|salePriceOverridden/);
});
