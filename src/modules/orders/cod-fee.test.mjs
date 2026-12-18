// MINI PHASE 11 - COD fee (replaces the storefront Platform Fee).
//   node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/orders/cod-fee.test.mjs
// [EXECUTED]     the real cod-fee.util.ts / invoice-view.util.ts / invoice-snapshot.core.ts run under node
// [SOURCE-LEVEL] pins how OrdersService wires the fee (the Nest service itself needs jest + Prisma, not available offline)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { computeCodFee, codFeeApplies, feeAfterItemEdit, orderFeeLabel, paymentMethodFeeSnapshot, COD_FEE_PERCENT, FEE_KIND_COD, FEE_KIND_PLATFORM } from "./cod-fee.util.ts";
import { buildSummaryRows, computeInvoiceTotals } from "../invoices/invoice-view.util.ts";
import { applySnapshotToOrder } from "../invoices/invoice-snapshot.core.ts";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const svc = read("./orders.service.ts");

test("[EXECUTED] the rate is 1%", () => assert.equal(COD_FEE_PERCENT, 1));

test("[EXECUTED] fee = 1% of the product price, exact", () => {
  for (const [price, fee] of [[100, 1], [1000, 10], [2000, 20], [1900, 19], [3900, 39], [450, 5], [999, 10], [1, 0], [150, 2]]) {
    assert.equal(computeCodFee(price), fee, String(price));
  }
});
test("[EXECUTED] half-paisa rounds up, never float noise", () => {
  assert.equal(computeCodFee(50), 1); // 0.5 -> 1 (Math.round)
  assert.equal(computeCodFee(149), 1); // 1.49 -> 1
  for (const p of [333, 1234, 5555, 98765, 123457]) {
    const f = computeCodFee(p);
    assert.ok(Number.isInteger(f), "fee is a whole amount");
    assert.ok(Math.abs(f - p / 100) <= 0.5 + 1e-9, String(p));
  }
});
test("[EXECUTED] zero / negative / non-finite product price gives no fee", () => {
  for (const v of [0, -5, NaN, Infinity, undefined, null]) assert.equal(computeCodFee(v), 0);
});
test("[EXECUTED] fee applies to the COD workflow only", () => {
  assert.equal(codFeeApplies("cod"), true);
  assert.equal(codFeeApplies(" COD "), true);
  for (const g of ["bkash", "card", "", null, undefined]) assert.equal(codFeeApplies(g), false, String(g));
});
test("[EXECUTED] payment method changes zero the COD fee for non-COD and restore it when switched back", () => {
  assert.deepEqual(paymentMethodFeeSnapshot({ paymentMethod: "bKash", subtotal: 2000, discountAmount: 100, deliveryCharge: 60 }), { platformFee: 0, feeKind: "PLATFORM", codFeeSnapshot: 20, codFeeManual: false, total: 1960 });
  assert.deepEqual(paymentMethodFeeSnapshot({ paymentMethod: "cod", subtotal: 2000, discountAmount: 100, deliveryCharge: 60 }), { platformFee: 20, feeKind: "COD", codFeeSnapshot: 20, codFeeManual: false, total: 1980 });
});
test("[EXECUTED] persisted COD fee survives every supported method and can be manually adjusted", () => {
  for (const method of ["bkash", "nagad", "bank"]) {
    const away = paymentMethodFeeSnapshot({ paymentMethod: method, subtotal: 2000, discountAmount: 100, deliveryCharge: 60, savedCodFee: 37, manualCodFee: true });
    assert.equal(away.platformFee, 0);
    assert.equal(away.total, 1960);
    assert.equal(away.codFeeSnapshot, 37);
    const back = paymentMethodFeeSnapshot({ paymentMethod: "cod", subtotal: 2000, discountAmount: 100, deliveryCharge: 60, savedCodFee: away.codFeeSnapshot, manualCodFee: true });
    assert.equal(back.platformFee, 37);
    assert.equal(back.total, 1997);
  }
  assert.equal(paymentMethodFeeSnapshot({ paymentMethod: "cod", subtotal: 2000, discountAmount: 0, deliveryCharge: 0, savedCodFee: 8, manualCodFee: true }).platformFee, 8);
  assert.equal(paymentMethodFeeSnapshot({ paymentMethod: "cod", subtotal: 2000, discountAmount: 0, deliveryCharge: 0, savedCodFee: 42, manualCodFee: true }).platformFee, 42);
});
test("[EXECUTED] historical platform fees are not misidentified as COD fees on the first method change", () => {
  const snapshot = paymentMethodFeeSnapshot({ paymentMethod: "cod", previousMethod: "bank", subtotal: 2000, discountAmount: 0, deliveryCharge: 0, currentFee: 99, savedCodFee: null });
  assert.equal(snapshot.platformFee, 20);
  assert.equal(snapshot.codFeeSnapshot, 20);
});
test("[EXECUTED] label: COD orders say COD Fee, everything else (all historical rows) says Platform Fee", () => {
  assert.equal(orderFeeLabel(FEE_KIND_COD), "COD Fee");
  for (const k of [FEE_KIND_PLATFORM, null, undefined, "", "x"]) assert.equal(orderFeeLabel(k), "Platform Fee");
});

test("[EXECUTED] fee is included in the payable total exactly once (total = subtotal - discount + delivery + fee)", () => {
  const subtotal = 1900, discount = 190, delivery = 60;
  const fee = computeCodFee(subtotal); // basis is BEFORE the coupon
  assert.equal(fee, 19);
  const total = subtotal - discount + delivery + fee;
  assert.equal(total, 1789);
  const t = computeInvoiceTotals({ subtotal, discountAmount: discount, deliveryCharge: delivery, platformFee: fee, total, paymentStatus: "UNPAID", payments: [] });
  assert.equal(t.adjustmentCents, 0, "no hidden adjustment: the fee is counted once");
  // counting it twice would leave an adjustment
  const twice = computeInvoiceTotals({ subtotal, discountAmount: discount, deliveryCharge: delivery, platformFee: fee, total: total + fee, paymentStatus: "UNPAID", payments: [] });
  assert.notEqual(twice.adjustmentCents, 0);
});

test("[EXECUTED] invoice rows: COD Fee label for COD orders, Platform Fee label for historical ones; amounts unchanged", () => {
  const t = computeInvoiceTotals({ subtotal: 2000, discountAmount: 0, deliveryCharge: 60, platformFee: 20, total: 2080, paymentStatus: "UNPAID", payments: [] });
  const cod = buildSummaryRows(t, "COD Fee").find((r) => r.key === "platformFee");
  const hist = buildSummaryRows(t).find((r) => r.key === "platformFee");
  assert.equal(cod.label, "COD Fee");
  assert.equal(hist.label, "Platform Fee");
  assert.equal(cod.value, hist.value);
});
test("[EXECUTED] an old snapshot without feeKind is read as PLATFORM (historical invoices unchanged)", () => {
  const live = { id: "o1", platformFee: 5, total: 2065 };
  const old = { version: 1, customerName: "A", customerPhone: "1", customerEmail: null, shippingAddress: "x", subtotal: 2000, discountAmount: 0, deliveryCharge: 60, platformFee: 5, total: 2065, items: [] };
  const out = applySnapshotToOrder(live, old);
  assert.equal(out.feeKind, "PLATFORM");
  assert.equal(out.platformFee, 5);
  assert.equal(out.total, 2065);
});

// ---------------------------------------------------------------- [SOURCE-LEVEL]
test("[SOURCE-LEVEL] storefront create() no longer reads the platform_fee setting", () => {
  assert.doesNotMatch(svc, /getPlatformFee|resolvePlatformFee|PLATFORM_FEE_SETTING_KEY/);
});
test("[SOURCE-LEVEL] the fee is computed on the server from the resolved subtotal, once, and persisted with feeKind", () => {
  assert.match(svc, /const platformFee = chargesCodFee \? computeCodFee\(subtotal\) : 0;/);
  assert.equal((svc.match(/subtotal - discountAmount \+ deliveryCharge \+ platformFee/g) ?? []).length >= 1, true);
  assert.equal((svc.match(/computeCodFee\(/g) ?? []).length, 1, "one calculation site in the order pipeline");
  assert.match(svc, /feeKind,\n\s+codFeeSnapshot: feeKind === FEE_KIND_COD \? platformFee : null/);
});
test("[SOURCE-LEVEL] the quote is produced by the same create() pipeline; platformFee is 0 and codFee comes from it", () => {
  assert.match(svc, /platformFee: 0,\n\s+codFee: preview\.codFee,/);
  assert.match(svc, /dryRun: true, quote: true/);
});
test("[SOURCE-LEVEL] client-supplied fee fields are not read by the storefront pipeline", () => {
  const dto = read("./dto/create-orders.dto.ts") + read("./dto/quote-order.dto.ts");
  assert.doesNotMatch(dto, /platformFee|codFee|feeKind/);
  const start = svc.indexOf("async create(");
  const createBody = svc.slice(start, svc.indexOf("\n  async ", start + 10));
  assert.doesNotMatch(createBody, /dto\.codFee|dto\.feeKind|dto\.platformFee/);
});
test("[SOURCE-LEVEL] the migration is additive only (no drop / delete / update / truncate)", () => {
  const sql = readFileSync(new URL("../../../prisma/migrations/20270121010000_order_fee_kind/migration.sql", import.meta.url), "utf8")
    .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assert.match(sql, /ADD COLUMN IF NOT EXISTS "feeKind"/);
  assert.doesNotMatch(sql, /\b(DROP|DELETE|UPDATE|TRUNCATE|ALTER COLUMN|RENAME)\b/i);
});

// ---------------------------------------------------------------- parity vectors (identical file in the frontend repo)
test("[EXECUTED] backend matches the shared COD fee vectors (independently generated with Decimal, incl. half-paisa edges)", () => {
  const { vectors } = JSON.parse(readFileSync(new URL("./cod-fee-vectors.json", import.meta.url), "utf8"));
  assert.ok(vectors.length >= 100);
  for (const [price, fee] of vectors) assert.equal(computeCodFee(price), fee, `price ${price}`);
});

// ---------------------------------------------------------------- admin item edit (pending orders)
test("[EXECUTED] item edit: a COD order's fee follows the new product price; total stays subtotal - discount + delivery + fee", () => {
  const fee = feeAfterItemEdit({ feeKind: "COD", currentFee: 20, newSubtotal: 3900 });
  assert.equal(fee, 39);
  const down = feeAfterItemEdit({ feeKind: "COD", currentFee: 39, newSubtotal: 450 });
  assert.equal(down, 5); // 4.5 -> 5 (00B: whole amount)
  assert.equal(450 - 0 + 60 + down, 515);
});
test("[EXECUTED] item edit: historical PLATFORM orders keep their stored fee snapshot exactly", () => {
  for (const k of ["PLATFORM", undefined, null, ""]) {
    assert.equal(feeAfterItemEdit({ feeKind: k, currentFee: 5, newSubtotal: 99999 }), 5);
    assert.equal(feeAfterItemEdit({ feeKind: k, currentFee: 0, newSubtotal: 99999 }), 0, "admin-created orders stay fee-free");
  }
});
test("[EXECUTED] item edit: an explicit permission-gated admin override still wins, even at 0", () => {
  assert.equal(feeAfterItemEdit({ feeKind: "COD", currentFee: 20, newSubtotal: 2000, override: 0 }), 0);
  assert.equal(feeAfterItemEdit({ feeKind: "PLATFORM", currentFee: 5, newSubtotal: 2000, override: 12 }), 12);
});
test("[SOURCE-LEVEL] updateItems uses feeAfterItemEdit, persists the recomputed fee for COD orders and never touches feeKind", () => {
  const start = svc.indexOf("async updateItems(");
  const body = svc.slice(start, svc.indexOf("private async hasEditReplay", start));
  assert.match(body, /feeAfterItemEdit\(\{/);
  assert.match(body, /dto\.platformFee !== undefined \|\| isCodFeeOrder \? \{ platformFee \}/);
  assert.match(body, /codFeeSnapshot: platformFee, codFeeManual: dto\.platformFee !== undefined \|\| !!\(current as any\)\.codFeeManual/);
  assert.doesNotMatch(body, /feeKind:\s*(FEE_KIND|')/, "an edit never rewrites feeKind");
  assert.match(body, /data: \{ amount: total \}/, "the single COD payment row follows the new total (unchanged rule)");
  assert.match(body, /status: viaOverride \? OrderStatus\.PROCESSING : OrderStatus\.PENDING/, "still PENDING-only except the existing Super Admin override window");
});
