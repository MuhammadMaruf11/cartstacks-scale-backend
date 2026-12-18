// MINI PHASE 00D-A, D3 - strict number input for the variation money fields.
//   node --import ./scripts/lib/register-ts-resolver.mjs --test src/common/utils/strict-number-input.test.mjs
// Sections are labelled by what they really are:
//   [EXECUTED]      the real strict-number-input.util.ts / integer-price.util.ts / price-calc.util.ts run under node
//   [PIPELINE-EMU]  for each VariationDto field the decorator list is READ FROM create-products.dto.ts, then the REAL transform and the
//                   REAL validators' underlying functions are applied in the order class-transformer / class-validator would. This is an
//                   emulation: it is NOT the Nest / class-transformer / class-validator pipeline (those packages are not installed here).
//   [SOURCE]        reads source to pin wiring.
// The REAL pipeline is covered by src/modules/products/dto/variation-strict-number.pipeline.spec.ts (jest) - see its header.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { strictNumberInput, transformStrictNumber } from "./strict-number-input.util.ts";
import { checkWholePrice, MAX_WHOLE_PRICE } from "./integer-price.util.ts";
import { checkPercent } from "./price-calc.util.ts";

// ------------------------------------------------------------------------------------------------ [EXECUTED] the transform alone
test("[EXECUTED] valid plain numeric strings are converted to numbers (whitespace around them is trimmed)", () => {
  assert.equal(strictNumberInput("4500"), 4500);
  assert.equal(strictNumberInput(" 4500 "), 4500);
  assert.equal(strictNumberInput("\t12\n"), 12);
  assert.equal(strictNumberInput("0"), 0);
  assert.equal(strictNumberInput("007"), 7);
  assert.equal(strictNumberInput(String(MAX_WHOLE_PRICE)), MAX_WHOLE_PRICE);
  assert.equal(strictNumberInput(4500), 4500);
  assert.equal(strictNumberInput(0), 0);
});

test("[EXECUTED] decimal percentages stay decimal (2.88 is not rounded to 3)", () => {
  assert.strictEqual(strictNumberInput("2.88"), 2.88);
  assert.strictEqual(strictNumberInput(" 2.88 "), 2.88);
  assert.strictEqual(strictNumberInput("12.5"), 12.5);
  assert.strictEqual(strictNumberInput(2.88), 2.88);
  assert.deepEqual(checkPercent(strictNumberInput("2.88")), { ok: true, value: 2.88 });
});

test("[EXECUTED] blank input means 'not provided' (undefined) - it can never silently become 0", () => {
  for (const blank of [undefined, null, "", " ", "   ", "\t", "\n", " \t\r\n "]) {
    const out = strictNumberInput(blank);
    assert.strictEqual(out, undefined, JSON.stringify(blank));
    assert.notStrictEqual(out, 0);
  }
  // contrast: the legacy Number() behaviour this transform replaces
  assert.equal(Number("   "), 0);
  assert.equal(Number(true), 1);
  assert.equal(Number([]), 0);
  assert.equal(Number("0x10"), 16);
  assert.equal(Number("1e3"), 1000);
});

test("[EXECUTED] true / false / arrays / objects / hex / exponent / malformed strings come back UNCHANGED (so the validator rejects them)", () => {
  const arr = [7], obj = { a: 1 }, emptyArr = [], emptyObj = {};
  assert.strictEqual(strictNumberInput(true), true);
  assert.strictEqual(strictNumberInput(false), false);
  assert.strictEqual(strictNumberInput(arr), arr);
  assert.strictEqual(strictNumberInput(emptyArr), emptyArr);
  assert.strictEqual(strictNumberInput(obj), obj);
  assert.strictEqual(strictNumberInput(emptyObj), emptyObj);
  for (const bad of ["0x10", "0X1F", "1e3", "1E3", "1e-3", "+5", "-5", "abc", "12abc", "1,000", "1 000", "1_000", ".5", "5.", "1..2", "--5", "Infinity", "NaN", "١٢٣"]) {
    assert.strictEqual(strictNumberInput(bad), bad, JSON.stringify(bad));
  }
  assert.ok(Number.isNaN(strictNumberInput(NaN)));
  assert.strictEqual(strictNumberInput(Infinity), Infinity);
  assert.deepEqual(arr, [7]);
  assert.deepEqual(obj, { a: 1 });
});

test("[EXECUTED] the class-transformer adapter reads { value } and gives the same result", () => {
  for (const v of ["4500", " 7 ", "2.88", "   ", "", null, undefined, true, "0x10", [1], {}, 5]) {
    const a = transformStrictNumber({ value: v }), b = strictNumberInput(v);
    assert.ok(Object.is(a, b) || (a === b), JSON.stringify(v));
  }
});

// ------------------------------------------------------------------------------------------------ [SOURCE] + [PIPELINE-EMU]
const DTO = readFileSync(new URL("../../modules/products/dto/create-products.dto.ts", import.meta.url), "utf8");

/** { field -> { optional, decorators[] } } for the properties of `export class <name>` (decorators = their source lines). */
function dtoProps(name) {
  const start = DTO.indexOf(`export class ${name} {`);
  assert.ok(start >= 0, `${name} not found`);
  const end = DTO.indexOf("\nexport class ", start + 10);
  const lines = DTO.slice(start, end < 0 ? undefined : end).split("\n").slice(1);
  const props = {};
  let dec = [];
  for (const line of lines) {
    const t = line.trim();
    if (t === "" || t.startsWith("//")) continue;
    if (t.startsWith("@")) { dec.push(t); continue; }
    const m = /^(\w+)([?!])?:/.exec(t);
    if (m) props[m[1]] = { optional: dec.includes("@IsOptional()"), decorators: dec };
    dec = [];
  }
  return props;
}
const V = dtoProps("VariationDto");
const WHOLE_FIELDS = ["price", "purchasePrice", "salePrice", "finalPriceOverride"];
const MONEY_FIELDS = [...WHOLE_FIELDS, "discountValue"];

test("[SOURCE] the five fields use @Transform(transformStrictNumber) - not the lenient Number() transformNumber", () => {
  for (const f of MONEY_FIELDS) {
    assert.ok(V[f], `${f} missing`);
    assert.ok(V[f].decorators.includes("@Transform(transformStrictNumber)"), `${f}: ${V[f].decorators.join(" ")}`);
    assert.ok(!V[f].decorators.some((d) => d.includes("transformNumber")), `${f} still uses transformNumber`);
  }
  for (const f of WHOLE_FIELDS) assert.ok(V[f].decorators.includes("@IsWholePrice()"), `${f} lacks @IsWholePrice()`);
  assert.ok(V.discountValue.decorators.includes("@IsNumber()") && V.discountValue.decorators.includes("@Min(0)"));
  assert.equal(V.price.optional, false, "price is required");
  for (const f of ["purchasePrice", "salePrice", "finalPriceOverride", "discountValue"]) assert.equal(V[f].optional, true, `${f} is optional`);
});

/** class-transformer (@Transform) first, then class-validator: @IsOptional skips undefined/null, then each validator decorator on the field. */
function pipeline(cls, field, raw) {
  const { decorators, optional } = cls[field];
  const value = decorators.includes("@Transform(transformStrictNumber)") ? strictNumberInput(raw) : raw;
  if (optional && (value === undefined || value === null)) return { ok: true, skipped: true, value };
  const failures = [];
  if (decorators.includes("@IsWholePrice()") && !checkWholePrice(value).ok) failures.push("isWholePrice");
  if (decorators.includes("@IsNumber()") && !(typeof value === "number" && Number.isFinite(value))) failures.push("isNumber");
  if (decorators.includes("@Min(0)") && !(typeof value === "number" && value >= 0)) failures.push("min");
  return { ok: failures.length === 0, failures, value };
}

test("[PIPELINE-EMU] whole-price fields accept valid whole values and convert them to numbers", () => {
  for (const f of WHOLE_FIELDS) {
    for (const [raw, want] of [["5", 5], [5, 5], ["4500", 4500], [" 4500 ", 4500], [0, 0], ["0", 0], [MAX_WHOLE_PRICE, MAX_WHOLE_PRICE], [String(MAX_WHOLE_PRICE), MAX_WHOLE_PRICE]]) {
      const r = pipeline(V, f, raw);
      assert.ok(r.ok, `${f} ${JSON.stringify(raw)} -> ${JSON.stringify(r)}`);
      assert.strictEqual(r.value, want, `${f} ${JSON.stringify(raw)}`);
    }
  }
});

test("[PIPELINE-EMU] whole-price fields reject true/false/arrays/objects/0x10/1e3/+5/-5/malformed strings", () => {
  const bad = [true, false, [], [7], {}, { a: 1 }, "0x10", "1e3", "1e-3", "+5", "-5", -5, "abc", "12abc", "1,000", "1_000", ".5", "5.", "١٢٣", NaN, Infinity, -Infinity, MAX_WHOLE_PRICE + 1, String(MAX_WHOLE_PRICE + 1)];
  for (const f of WHOLE_FIELDS) for (const raw of bad) {
    const r = pipeline(V, f, raw);
    assert.equal(r.ok, false, `${f} must reject ${JSON.stringify(raw)} but got value ${JSON.stringify(r.value)}`);
    assert.ok(!r.skipped, `${f} ${JSON.stringify(raw)} must not be treated as blank`);
  }
});

test("[PIPELINE-EMU] decimal money is rejected where a whole price is required (never rounded)", () => {
  for (const f of WHOLE_FIELDS) for (const raw of ["5.5", "12.50", "0.5", "449.99", 5.5, 0.1, 12.5]) {
    const r = pipeline(V, f, raw);
    assert.equal(r.ok, false, `${f} ${JSON.stringify(raw)}`);
    assert.ok(r.failures.includes("isWholePrice"));
  }
});

test("[PIPELINE-EMU] whitespace-only / empty / null: required price FAILS, optional fields are skipped as 'not provided' - never 0", () => {
  for (const raw of ["", " ", "   ", "\t", "\n", null, undefined]) {
    const price = pipeline(V, "price", raw);
    assert.equal(price.ok, false, `price ${JSON.stringify(raw)} must fail (required)`);
    assert.notStrictEqual(price.value, 0);
    for (const f of ["purchasePrice", "salePrice", "finalPriceOverride", "discountValue"]) {
      const r = pipeline(V, f, raw);
      assert.ok(r.ok && r.skipped, `${f} ${JSON.stringify(raw)}`);
      assert.strictEqual(r.value, undefined, `${f} ${JSON.stringify(raw)} must be undefined, not 0`);
    }
  }
});

test("[PIPELINE-EMU] discountValue: 2.88 stays 2.88; 0 is valid; negatives and non-numbers are rejected", () => {
  assert.deepEqual([pipeline(V, "discountValue", "2.88").ok, pipeline(V, "discountValue", "2.88").value], [true, 2.88]);
  assert.strictEqual(pipeline(V, "discountValue", " 2.88 ").value, 2.88);
  assert.strictEqual(pipeline(V, "discountValue", 2.88).value, 2.88);
  assert.deepEqual([pipeline(V, "discountValue", "0").ok, pipeline(V, "discountValue", "0").value], [true, 0]);
  assert.deepEqual([pipeline(V, "discountValue", "120").ok, pipeline(V, "discountValue", "120").value], [true, 120]);
  for (const raw of ["-1", -1, "-2.88", true, false, [], [7], {}, "0x10", "1e3", "+5", "abc", NaN, Infinity]) {
    assert.equal(pipeline(V, "discountValue", raw).ok, false, JSON.stringify(raw));
  }
});

test("[PIPELINE-EMU] CHARACTERISATION (not changed by D3): the string \"5.0\" is converted to 5 by the DTO transform and accepted; \"5.5\" is rejected", () => {
  // checkWholePrice(\"5.0\") alone rejects the STRING (the frontend does too - see the D4 parity test), but the DTO converts \"5.0\" to the
  // number 5 first, and 5 is a whole number. Lenient, not lossy; pinned so a change is a conscious decision.
  assert.equal(checkWholePrice("5.0").ok, false);
  assert.deepEqual([pipeline(V, "price", "5.0").ok, pipeline(V, "price", "5.0").value], [true, 5]);
  assert.equal(pipeline(V, "price", "5.5").ok, false);
});

test("[SOURCE] the other (lenient) numeric fields were NOT switched: stock / weight keep transformNumber; order-manage DTO untouched", () => {
  assert.ok(V.stock.decorators.includes("@Transform(transformNumber)"));
  assert.ok(V.weight.decorators.includes("@Transform(transformNumber)"));
  const om = readFileSync(new URL("../../modules/orders/crud/dto/order-manage.dto.ts", import.meta.url), "utf8");
  assert.doesNotMatch(om, /transformStrictNumber|IsWholePrice/, "imported/manual order money rules (2 decimals) must stay as they were");
});
