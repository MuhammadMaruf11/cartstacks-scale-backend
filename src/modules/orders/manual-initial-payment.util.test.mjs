import test from "node:test";
import assert from "node:assert/strict";
import { manualInitialPaymentError, resolveManualInitialPaymentAmount } from "./manual-initial-payment.util.ts";

test("PARTIALLY_PAID requires a positive exact amount", () => {
  assert.match(manualInitialPaymentError("PARTIALLY_PAID", undefined), /exact amount/);
  assert.match(manualInitialPaymentError("PARTIALLY_PAID", 0), /exact amount/);
  assert.match(manualInitialPaymentError("PARTIALLY_PAID", Number.NaN), /exact amount/);
  assert.equal(manualInitialPaymentError("PARTIALLY_PAID", 125.5), null);
});

test("partial receipt must be strictly below the computed server total", () => {
  assert.match(manualInitialPaymentError("PARTIALLY_PAID", 1000, 1000), /less than the order total/);
  assert.match(manualInitialPaymentError("PARTIALLY_PAID", 1001, 1000), /less than the order total/);
  assert.equal(manualInitialPaymentError("PARTIALLY_PAID", 999.99, 1000), null);
});

test("other payment statuses reject a client-supplied amount", () => {
  assert.equal(manualInitialPaymentError("UNPAID", undefined), null);
  assert.equal(manualInitialPaymentError("PAID", undefined), null);
  assert.match(manualInitialPaymentError("UNPAID", 100), /only valid/);
});

test("the recorded amount is the partial receipt, otherwise the full order total", () => {
  assert.equal(resolveManualInitialPaymentAmount("PARTIALLY_PAID", 250.25, 1000), 250.25);
  assert.equal(resolveManualInitialPaymentAmount("PAID", undefined, 1000), 1000);
  assert.equal(resolveManualInitialPaymentAmount("UNPAID", undefined, 1000), 1000);
});
