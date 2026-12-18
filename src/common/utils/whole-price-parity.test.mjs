// MINI PHASE 00D-A, D4 - BACKEND half of the whole-price parity check.
//   node --import ./scripts/lib/register-ts-resolver.mjs --test src/common/utils/whole-price-parity.test.mjs
// The same VECTORS table is asserted against the FRONTEND implementation (src/lib/wholePrice.ts) in frontend tests/p00da/whole-price-parity.test.mjs.
// Both sides pass the identical table => they agree on every accepted / rejected input. The frontend test can ALSO load this backend module
// side by side (BACKEND_DIR=<backend root>) and compare the two results field by field.
import test from "node:test";
import assert from "node:assert/strict";
import { checkWholePrice, isWholePrice, MAX_WHOLE_PRICE } from "./integer-price.util.ts";

// ---- SHARED VECTORS (keep byte-identical in backend src/common/utils/whole-price-parity.test.mjs and frontend tests/p00da/whole-price-parity.test.mjs) ----
const MAX = 9_999_999_999;
// [raw, expectedOk, expectedValue (accepted only), label]
const VECTORS = [
  [5, true, 5, "number 5"], ["5", true, 5, 'string "5"'], [0, true, 0, "number 0"], ["0", true, 0, 'string "0"'],
  [" 5 ", true, 5, "padded string (trimmed)"], ["007", true, 7, "leading zeros"], ["4500", true, 4500, '"4500"'],
  [MAX, true, MAX, "maximum (number)"], [String(MAX), true, MAX, "maximum (string)"],
  ["+5", false, undefined, 'leading "+" is malformed'],
  ["5.0", false, undefined, 'string "5.0"'], ["5.5", false, undefined, 'string "5.5"'], [5.5, false, undefined, "number 5.5"], ["12.50", false, undefined, '"12.50"'],
  ["-5", false, undefined, 'string "-5"'], [-5, false, undefined, "number -5"],
  ["1e3", false, undefined, "exponent"], ["0x10", false, undefined, "hex"],
  ["", false, undefined, "empty string"], ["   ", false, undefined, "whitespace only"], ["\t\n", false, undefined, "tab/newline only"],
  [true, false, undefined, "true"], [false, false, undefined, "false"],
  [[], false, undefined, "empty array"], [[5], false, undefined, "array [5]"], [{}, false, undefined, "empty object"], [{ a: 5 }, false, undefined, "object"],
  [null, false, undefined, "null"], [undefined, false, undefined, "undefined"],
  [NaN, false, undefined, "NaN"], [Infinity, false, undefined, "Infinity"], [-Infinity, false, undefined, "-Infinity"],
  [MAX + 1, false, undefined, "maximum + 1 (number)"], [String(MAX + 1), false, undefined, "maximum + 1 (string)"],
  ["abc", false, undefined, "letters"], ["12abc", false, undefined, "digits + letters"], ["1,000", false, undefined, "thousands comma"], ["1_000", false, undefined, "underscore"],
  [".5", false, undefined, '".5"'], ["5.", false, undefined, '"5."'], ["١٢٣", false, undefined, "non-ASCII digits"],
];
// ---- END SHARED VECTORS ----

test("[EXECUTED] backend checkWholePrice accepts / rejects exactly the shared vectors", () => {
  for (const [raw, ok, value, label] of VECTORS) {
    const r = checkWholePrice(raw);
    assert.equal(r.ok, ok, `${label}: ${JSON.stringify(raw)} -> ${JSON.stringify(r)}`);
    assert.equal(isWholePrice(raw), ok, label);
    if (ok) assert.strictEqual(r.value, value, label);
    else assert.ok(typeof r.reason === "string" && r.reason.length > 0, label);
  }
});

test("[EXECUTED] backend: maximum supported value is the shared MAX; zero is valid; \"+5\" is rejected, \"-5\" reads as negative", () => {
  assert.equal(MAX_WHOLE_PRICE, MAX);
  assert.equal(checkWholePrice(0).ok, true);
  assert.equal(checkWholePrice(MAX).ok, true);
  assert.equal(checkWholePrice(MAX + 1).ok, false);
  assert.equal(checkWholePrice("+5").ok, false);
  assert.match(checkWholePrice("-5").reason, /negative/);
  assert.match(checkWholePrice("5.0").reason, /no decimals/);
});

test("[EXECUTED] backend: the checker never mutates its input", () => {
  const arr = [5], obj = { a: 5 };
  checkWholePrice(arr); checkWholePrice(obj);
  assert.deepEqual(arr, [5]); assert.deepEqual(obj, { a: 5 });
});
