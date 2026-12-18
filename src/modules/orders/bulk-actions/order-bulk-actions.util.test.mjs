import test from "node:test";
import assert from "node:assert/strict";
import {
  BULK_STATUS_TARGETS, BULK_PAYMENT_TARGETS, classifyStatusChange, classifyPaymentChange, orderDeleteBlocker, classifyDelete,
  classifyRestore, validateBulkEditChanges, classifyBulkEdit, touchesMoney, EXPORT_COLUMNS, orderToExportRows, exportFileName,
  bulkEditFieldsPresent,
} from "./order-bulk-actions.util.ts";
import { register } from "node:module";
import { TEMPLATE_COLUMNS, toCsv, parseBulkCsvText } from "../bulk-csv/order-bulk-csv.util.ts";

// The real transition table lives in a file whose own imports are extensionless (fine for Nest/tsc, not for plain node): resolve those
// to .ts for this test only, so the verdicts are checked against the REAL table rather than a copy that could drift.
register("data:text/javascript," + encodeURIComponent(
  "export async function resolve(s,c,n){try{return await n(s,c)}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e}}",
));
const { ALLOWED_STATUS_TRANSITIONS } = await import("../order-stock-policy.util.ts");

const T = ALLOWED_STATUS_TRANSITIONS;
const kinds = (v) => v.kind;

// ----------------------------------------------------------------------------------------------------------- status
test("status: every verdict agrees with the real transition table", () => {
  for (const from of Object.keys(T)) {
    for (const to of BULK_STATUS_TARGETS) {
      const v = classifyStatusChange(from, to, T);
      if (from === to) assert.equal(v.kind, "unchanged", `${from}->${to}`);
      else if (["COMPLETED", "CANCELLED", "RETURNED", "REFUNDED", "FAILED_DELIVERY"].includes(from)) assert.equal(v.kind, "skipped", `${from}->${to} is a reopen`);
      else assert.equal(v.kind, T[from].includes(to) ? "eligible" : "skipped", `${from}->${to}`);
    }
  }
});
test("status: PENDING is not a bulk target, reopen is never bulk, reasons are given", () => {
  assert.equal(classifyStatusChange("CONFIRMED", "PENDING", T).kind, "skipped");
  const r = classifyStatusChange("CANCELLED", "PROCESSING", T);
  assert.equal(r.kind, "skipped");
  assert.match(r.reason, /reopening/i);
  assert.match(classifyStatusChange("PENDING", "SHIPPED", T).reason, /CONFIRMED \/ CANCELLED/);
});
test("status: cancel / complete / return are now bulk targets (each order still judged on its own state)", () => {
  assert.equal(classifyStatusChange("PENDING", "CANCELLED", T).kind, "eligible");
  assert.equal(classifyStatusChange("SHIPPED", "COMPLETED", T).kind, "eligible");
  assert.equal(classifyStatusChange("SHIPPED", "RETURNED", T).kind, "eligible");
  assert.equal(classifyStatusChange("SHIPPED", "CANCELLED", T).kind, "skipped");
});

// ----------------------------------------------------------------------------------------------------------- payment
test("payment: same value is unchanged only when the payment rows agree too", () => {
  assert.equal(classifyPaymentChange({ orderStatus: "SHIPPED", paymentStatus: "PAID", derivedStatus: "PAID" }, "PAID").kind, "unchanged");
  assert.equal(classifyPaymentChange({ orderStatus: "SHIPPED", paymentStatus: "PAID", derivedStatus: "UNPAID" }, "PAID").kind, "eligible");
});
test("payment: only PAID / UNPAID; refunded, partial and received money are protected", () => {
  assert.deepEqual([...BULK_PAYMENT_TARGETS], ["PAID", "UNPAID"]);
  assert.equal(classifyPaymentChange({ orderStatus: "SHIPPED", paymentStatus: "UNPAID" }, "REFUNDED").kind, "skipped");
  assert.equal(classifyPaymentChange({ orderStatus: "SHIPPED", paymentStatus: "UNPAID" }, "PARTIALLY_PAID").kind, "skipped");
  assert.match(classifyPaymentChange({ orderStatus: "SHIPPED", paymentStatus: "REFUNDED" }, "PAID").reason, /final/);
  assert.match(classifyPaymentChange({ orderStatus: "SHIPPED", paymentStatus: "PAID", derivedStatus: "PAID" }, "UNPAID").reason, /refund/);
  assert.equal(classifyPaymentChange({ orderStatus: "SHIPPED", paymentStatus: "PARTIALLY_PAID" }, "PAID").kind, "skipped");
  assert.equal(classifyPaymentChange({ orderStatus: "CANCELLED", paymentStatus: "UNPAID", receiptBlocked: "Cannot record a payment on an order that is cancelled" }, "PAID").kind, "skipped");
  assert.equal(classifyPaymentChange({ orderStatus: "CANCELLED", paymentStatus: "UNPAID" }, "UNPAID").kind, "unchanged");
});

// ------------------------------------------------------------------------------------------------------------ delete
test("delete: website = CANCELLED only; message keeps the 'cancel first' guidance", () => {
  const w = (status, extra = {}) => ({ kind: "WEBSITE", status, paymentStatus: "UNPAID", ...extra });
  assert.equal(orderDeleteBlocker(w("CANCELLED")), null);
  assert.match(orderDeleteBlocker(w("PENDING")), /Cancel the order first/);
  for (const s of ["CONFIRMED", "PROCESSING", "READY_TO_SHIP", "SHIPPED", "COMPLETED", "RETURNED", "REFUNDED", "FAILED_DELIVERY"]) {
    assert.equal(orderDeleteBlocker(w(s)), "Only cancelled orders can be deleted", s);
  }
  assert.equal(orderDeleteBlocker(w("CANCELLED", { paymentStatus: "PAID" })), null); // a cancelled order was already restocked
});
test("delete: third-party = CANCELLED, or PENDING with no payment; nothing in flight", () => {
  const t = (status, paymentStatus = "UNPAID") => ({ kind: "THIRD_PARTY", status, paymentStatus });
  assert.equal(orderDeleteBlocker(t("CANCELLED")), null);
  assert.equal(orderDeleteBlocker(t("PENDING")), null);
  assert.match(orderDeleteBlocker(t("PENDING", "PAID")), /payment recorded/);
  assert.match(orderDeleteBlocker(t("PENDING", "PARTIALLY_PAID")), /payment recorded/);
  for (const s of ["CONFIRMED", "PROCESSING", "READY_TO_SHIP", "SHIPPED", "COMPLETED", "RETURNED", "REFUNDED", "FAILED_DELIVERY"]) {
    assert.match(orderDeleteBlocker(t(s)), /Pending \(unpaid\) or Cancelled/, s);
  }
});
test("delete / restore verdicts", () => {
  assert.equal(classifyDelete({ kind: "WEBSITE", status: "CANCELLED", paymentStatus: "UNPAID", deletedAt: new Date() }).kind, "unchanged");
  assert.equal(classifyDelete({ kind: "WEBSITE", status: "PENDING", paymentStatus: "UNPAID" }).kind, "skipped");
  assert.equal(classifyDelete({ kind: "THIRD_PARTY", status: "PENDING", paymentStatus: "UNPAID" }).kind, "eligible");
  assert.equal(classifyRestore({ deletedAt: new Date() }).kind, "eligible");
  assert.equal(classifyRestore({ deletedAt: null }).kind, "unchanged");
});

// ---------------------------------------------------------------------------------------------------------- bulk edit
test("edit values: at least one field, ranges, no control characters, no unknown fields", () => {
  assert.deepEqual(validateBulkEditChanges({ sourcePlatform: "FACEBOOK" }), []);
  assert.deepEqual(validateBulkEditChanges({ deliveryCharge: 60, discountAmount: 0 }), []);
  assert.ok(validateBulkEditChanges({}).length);
  assert.ok(validateBulkEditChanges(null).length);
  assert.ok(validateBulkEditChanges({ sourcePlatform: "MYSPACE" }).length);
  assert.ok(validateBulkEditChanges({ deliveryCharge: -1 }).length);
  assert.ok(validateBulkEditChanges({ deliveryCharge: 1.234 }).length);
  assert.ok(validateBulkEditChanges({ deliveryCharge: Infinity }).length);
  assert.ok(validateBulkEditChanges({ paymentMethod: "  " }).length);
  assert.ok(validateBulkEditChanges({ externalStatus: "a\nb" }).length);
  assert.ok(validateBulkEditChanges({ externalStatus: "x".repeat(61) }).length);
  assert.ok(validateBulkEditChanges({ sourcePlatform: "OTHER", customerName: "x" }).length);
  assert.equal(touchesMoney({ deliveryCharge: 1 }), true);
  assert.equal(touchesMoney({ sourcePlatform: "OTHER" }), false);
  assert.deepEqual(bulkEditFieldsPresent({ sourcePlatform: "OTHER", paymentMethod: "bKash" }), ["sourcePlatform", "paymentMethod"]);
});

const tp = (o = {}) => ({ kind: "THIRD_PARTY", status: "PENDING", createdByStaff: false, sourcePlatform: "OTHER", deliveryCharge: 60, discountAmount: 0, moneyBlocker: null, ...o });
const web = (o = {}) => ({ kind: "WEBSITE", status: "PENDING", createdByStaff: true, sourcePlatform: "BIKUBUY", deliveryCharge: 60, discountAmount: 0, ...o });

test("edit: platform assignment rules per kind", () => {
  assert.deepEqual(classifyBulkEdit(tp(), { sourcePlatform: "FACEBOOK" }), { kind: "eligible", fields: ["sourcePlatform"] });
  assert.equal(classifyBulkEdit(tp(), { sourcePlatform: "OTHER" }).kind, "unchanged");
  assert.equal(classifyBulkEdit(tp(), { sourcePlatform: "BIKUBUY" }).kind, "skipped"); // reserved for website orders
  // 11EK rule R1: a website order (storefront OR staff-entered) never changes platform; re-sending its own platform is a no-op
  assert.match(classifyBulkEdit(web(), { sourcePlatform: "FACEBOOK" }).reason, /Website platform/);
  assert.match(classifyBulkEdit(web({ createdByStaff: false }), { sourcePlatform: "FACEBOOK" }).reason, /Website platform/);
  assert.equal(classifyBulkEdit(web(), { sourcePlatform: "BIKUBUY" }).kind, "unchanged");
  // 11EK rule R2: a third-party order changes platform only while PENDING / CONFIRMED
  assert.equal(classifyBulkEdit(tp({ status: "CONFIRMED" }), { sourcePlatform: "FACEBOOK" }).kind, "eligible");
  for (const status of ["PROCESSING", "READY_TO_SHIP", "SHIPPED", "COMPLETED", "CANCELLED"]) {
    assert.match(classifyBulkEdit(tp({ status }), { sourcePlatform: "FACEBOOK" }).reason, /can only be changed while it is PENDING or CONFIRMED/, status);
  }
  assert.equal(classifyBulkEdit(tp({ status: "SHIPPED" }), { sourcePlatform: "OTHER" }).kind, "unchanged", "same value is never blocked");
  assert.match(classifyBulkEdit(web({ deletedAt: new Date() }), { sourcePlatform: "FACEBOOK" }).reason, /restore/);
});
test("edit: third-party-only fields skip a website order as a whole (never half-applied)", () => {
  const v = classifyBulkEdit(web(), { sourcePlatform: "FACEBOOK", externalStatus: "Delivered" });
  assert.equal(v.kind, "skipped");
  assert.match(v.reason, /third-party/);
  assert.deepEqual(classifyBulkEdit(tp(), { externalStatus: "Delivered", paymentMethod: "bKash" }), { kind: "eligible", fields: ["paymentMethod", "externalStatus"] });
});
test("edit: money follows the order's own guards (third-party blocker; website PENDING only); unchanged amounts are a no-op", () => {
  assert.deepEqual(classifyBulkEdit(tp(), { deliveryCharge: 80 }), { kind: "eligible", fields: ["deliveryCharge"] });
  assert.equal(classifyBulkEdit(tp(), { deliveryCharge: 60 }).kind, "unchanged");
  assert.equal(classifyBulkEdit(tp({ deliveryCharge: "60.00" }), { deliveryCharge: 60 }).kind, "unchanged");
  assert.equal(classifyBulkEdit(tp({ moneyBlocker: "A payment is already recorded" }), { deliveryCharge: 80 }).reason, "A payment is already recorded");
  assert.deepEqual(classifyBulkEdit(web(), { discountAmount: 50 }), { kind: "eligible", fields: ["discountAmount"] });
  assert.match(classifyBulkEdit(web({ status: "CONFIRMED" }), { discountAmount: 50 }).reason, /PENDING/);
  // a blocked money edit does not hide an otherwise fine platform edit? No: all-or-nothing per order, reason says why
  assert.equal(classifyBulkEdit(tp({ moneyBlocker: "x" }), { sourcePlatform: "FACEBOOK", deliveryCharge: 80 }).kind, "skipped");
  // but when the money value already matches, only the platform is changed
  assert.deepEqual(classifyBulkEdit(tp({ moneyBlocker: "x" }), { sourcePlatform: "FACEBOOK", deliveryCharge: 60 }), { kind: "eligible", fields: ["sourcePlatform"] });
});

// ------------------------------------------------------------------------------------------------------------ export
test("export columns are exactly the 11EF import template columns, in the same order", () => {
  assert.deepEqual([...EXPORT_COLUMNS], [...TEMPLATE_COLUMNS]);
});
const order = (o = {}) => ({
  orderNumber: "BK-1", status: "SHIPPED", paymentStatus: "UNPAID", customerName: "Rahim", customerPhone: "+8801712345678",
  customerEmail: null, shippingAddress: "House 12, Road 5", discountAmount: 100, deliveryCharge: "60", platformFee: 0, total: 1160,
  paymentMethodSnapshot: "cod", identity: { platformName: "Daraz", platformOrderId: "DRZ-1" },
  items: [{ skuSnapshot: "TS-RED-M", quantity: 2, unitPrice: 450 }, { skuSnapshot: "TS-RED-L", quantity: 1, unitPrice: 300 }], ...o,
});
test("export: one row per item, order-level cells repeat, keys are template columns only", () => {
  const rows = orderToExportRows(order());
  assert.equal(rows.length, 2);
  for (const r of rows) assert.deepEqual(Object.keys(r).sort(), [...TEMPLATE_COLUMNS].sort());
  assert.equal(rows[0].operation, "UPDATE");
  assert.equal(rows[0].platform, "Daraz");
  assert.equal(rows[1].platform_order_id, "DRZ-1");
  assert.equal(rows[0].order_total, "1160.00");
  assert.equal(rows[1].order_total, "1160.00");
  assert.equal(rows[0].delivery_charge, "60.00");
  assert.equal(rows[1].sku, "TS-RED-L");
  assert.equal(rows[1].unit_price, "300.00");
  assert.equal(orderToExportRows(order({ items: [] })).length, 1);
});
test("export CSV: formulas in customer text are neutralised, numbers and +880 phones are not mangled, commas/quotes survive", () => {
  const rows = orderToExportRows(order({ customerName: '=HYPERLINK("http://x")', shippingAddress: '@cmd, "House" 4', items: [{ skuSnapshot: "-1+1", quantity: 1, unitPrice: -5 }] }));
  const csv = toCsv(TEMPLATE_COLUMNS, rows, true);
  assert.ok(csv.includes(`"'=HYPERLINK(""http://x"")"`), csv);
  assert.ok(csv.includes(`"'@cmd, ""House"" 4"`), csv);
  assert.ok(csv.includes("+8801712345678"));
  assert.ok(!csv.includes(",'+8801712345678"));
  assert.ok(csv.includes(",'-1+1,"));
});
test("export round-trip: the exported file is accepted by the 11EF importer's parser with no unknown columns", () => {
  const csv = toCsv(TEMPLATE_COLUMNS, orderToExportRows(order()), true);
  const parsed = parseBulkCsvText(csv);
  assert.deepEqual(parsed.unknownColumns, []);
  assert.equal(parsed.rows.length, 2);
});
test("export file name is a safe, dated .csv", () => {
  assert.equal(exportFileName(new Date(Date.UTC(2026, 10, 21, 5, 7))), "cartstacks-scale-orders-20261121-0507.csv");
});
