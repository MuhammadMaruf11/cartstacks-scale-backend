// MINI PHASE 07 - integer-only Product & Variation prices.
//   node --import ./scripts/lib/register-ts-resolver.mjs --test src/common/utils/integer-price.test.mjs
// Sections are labelled by what they really are:
//   [EXECUTED]      the real TypeScript modules run under node (pure functions: validator, CSV parser, CSV export rows)
//   [SOURCE-LEVEL]  reads the source to pin that a rule is wired in / a protected module is untouched
//                   (the Nest DTO pipe, ProductsService and OrdersService need the project's jest + Nest + Prisma, not available here)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkWholePrice, isWholePrice, wholePriceErrors, parseWholePrice, priceCsvText, MAX_WHOLE_PRICE } from "./integer-price.util.ts";
// (product-import.util / product-export.util pull in Nest transitively, so their wiring is pinned at source level below)

const read = (p) => readFileSync(p, "utf8");

// ---------------------------------------------------------------- [EXECUTED] validator
test("[EXECUTED] integers are accepted (number and numeric string), 0 included", () => {
  for (const v of [0, 1, 25, 4500, "0", "4500", " 4500 ", MAX_WHOLE_PRICE, 12.0]) assert.equal(isWholePrice(v), true, String(v));
  assert.deepEqual(checkWholePrice("4500"), { ok: true, value: 4500 });
});
test("[EXECUTED] decimals are rejected - never rounded or truncated", () => {
  for (const v of [12.5, 0.01, 99.99, "12.5", "12.50", "12.0", "0.5", ".5", "4500.00"]) {
    const r = checkWholePrice(v);
    assert.equal(r.ok, false, String(v));
    assert.match(r.reason, /whole number/);
  }
});
test("[EXECUTED] negative / NaN / Infinity / garbage / wrong types / too large are rejected", () => {
  for (const v of [-1, -0.5, "-5", NaN, Infinity, -Infinity, "abc", "12abc", "1e3", "0x10", "", "  ", null, undefined, true, {}, [], MAX_WHOLE_PRICE + 1, 1e15]) {
    assert.equal(isWholePrice(v), false, String(v));
  }
});
test("[EXECUTED] wholePriceErrors: per-variation, per-field messages; blank optionals skipped; price required only on create", () => {
  assert.deepEqual(wholePriceErrors([{ price: 100, salePrice: 90, purchasePrice: 50 }, { price: "200", salePrice: null, purchasePrice: "" }]), []);
  const e = wholePriceErrors([{ price: 100 }, { price: 10.5, salePrice: -1, purchasePrice: "x" }]);
  assert.equal(e.length, 3);
  assert.match(e[0], /Variation 2: "price" must be a whole number/);
  assert.match(e[1], /"salePrice" cannot be negative/);
  assert.match(e[2], /"purchasePrice" must be a whole number/);
  assert.deepEqual(wholePriceErrors([{ salePrice: 5 }], { requirePrice: true }), ['Variation 1: "price" is required']);
  assert.deepEqual(wholePriceErrors([{ salePrice: 5 }], { requirePrice: false }), []);
  assert.deepEqual(wholePriceErrors("not-an-array"), []);
});
test("[EXECUTED] the validator does not change its input", () => {
  const v = [{ price: 10.5 }];
  wholePriceErrors(v);
  assert.equal(v[0].price, 10.5);
});

// ---------------------------------------------------------------- [EXECUTED] CSV import cell parser
test("[EXECUTED] CSV import cell: whole numbers only", () => {
  assert.equal(parseWholePrice("4500"), 4500);
  assert.equal(parseWholePrice(" 0 "), 0);
  for (const v of ["12.5", "12.00", "-1", "1e3", "abc", "", "1,000", "৳100", "10.999", "99999999999"]) assert.equal(parseWholePrice(v), undefined, v);
});

// ---------------------------------------------------------------- [EXECUTED] CSV export
test("[EXECUTED] CSV export cell: whole prices have no '.00' (re-importable); a legacy decimal is exported as stored, not rounded", () => {
  assert.equal(priceCsvText("4500.00"), "4500");
  assert.equal(priceCsvText(3000), "3000");
  assert.equal(priceCsvText(null), "");
  assert.equal(priceCsvText(undefined), "");
  assert.equal(priceCsvText(3990.5), "3990.50");
  assert.equal(priceCsvText("2.25"), "2.25");
  // export -> import: every whole value the export writes is accepted by the import parser
  for (const stored of ["4500.00", 0, "1.00", 9999999999]) assert.notEqual(parseWholePrice(priceCsvText(stored)), undefined, String(stored));
});

// ---------------------------------------------------------------- [SOURCE-LEVEL] wiring
test("[SOURCE-LEVEL] VariationDto: price / salePrice / purchasePrice use @IsWholePrice (no @IsNumber/@Min left on them)", () => {
  const dto = read("src/modules/products/dto/create-products.dto.ts");
  const v = dto.slice(dto.indexOf("export class VariationDto"));
  assert.equal((v.match(/@IsWholePrice\(\)/g) || []).length, 4);
  assert.match(v, /@IsWholePrice\(\)\s+price!: number;/);
  assert.match(v, /@IsWholePrice\(\)\s+purchasePrice\?: number;/);
  assert.match(v, /@IsWholePrice\(\)\s+salePrice\?: number;/);
  assert.doesNotMatch(v, /Price must be positive/);
  assert.match(read("src/modules/products/dto/update-products.dto.ts"), /PartialType\(CreateProductDto\)/);
});
test("[SOURCE-LEVEL] ProductsService create AND update run the server-side whole-price check before any write", () => {
  const s = read("src/modules/products/products.service.ts");
  assert.match(s, /wholePriceErrors/);
  assert.equal((s.match(/this\.assertWholeVariationPrices\(dto\.variations, (true|false)\)/g) || []).length, 2);
  const create = s.slice(s.indexOf("async create("));
  assert.ok(create.indexOf("assertWholeVariationPrices") < create.indexOf("$transaction"), "create: validate before the transaction");
  const upd = s.slice(s.indexOf("async update("));
  assert.ok(upd.indexOf("assertWholeVariationPrices") < upd.indexOf("$transaction"), "update: validate before the transaction");
  assert.doesNotMatch(s, /Math\.round\(.*price/i, "no price rounding in ProductsService");
});
test("[SOURCE-LEVEL] CSV import (new importer) and bulk upload (legacy importer) both use the whole-price rule", () => {
  const imp = read("src/modules/products/bulk-upload/product-import.service.ts");
  assert.match(imp, /const n = parseWholePrice\(v\)/);
  assert.match(read("src/modules/products/bulk-upload/product-import.util.ts"), /export \{ parseWholePrice \} from/);
  const exp = read("src/modules/products/bulk-upload/product-export.util.ts");
  assert.match(exp, /price: priceText\(v\.price\)/);
  assert.match(exp, /salePrice: priceText\(v\.salePrice\)/);
  assert.match(exp, /purchasePrice: priceText\(v\.purchasePrice\)/);
  const bulk = read("src/modules/products/bulk-upload/bulk-upload.service.ts");
  assert.match(bulk, /checkWholePrice\(row\.price\)/);
  assert.match(bulk, /checkWholePrice\(row\.salePrice\)/);
});
test("[SOURCE-LEVEL] cart/checkout: the order price is resolved on the SERVER from the stored variation (client price ignored), and Order money code is untouched", () => {
  const o = read("src/modules/orders/orders.service.ts");
  const create = o.slice(o.indexOf("async createWithMeta"));
  assert.match(create, /resolveEffectivePrice\(/);
  assert.doesNotMatch(o, /integer-price|wholePriceErrors|checkWholePrice|IsWholePrice/, "no integer rule leaked into order / accounting code");
  for (const f of ["src/modules/orders/orders.service.ts", "src/common/utils/pricing.util.ts"]) assert.doesNotMatch(read(f), /integer-price/, f);
});
test("[SOURCE-LEVEL] schema is unchanged: Decimal(12,2) columns stay (integers fit), no MP07 migration", () => {
  const s = read("prisma/schema.prisma");
  const pv = s.slice(s.indexOf("model ProductVariation {"));
  assert.match(pv.slice(0, 1500), /price\s+Decimal\s+@db\.Decimal\(12, 2\)/);
});
