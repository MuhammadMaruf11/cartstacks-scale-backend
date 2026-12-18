import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  classifyPrintable, INVOICE_PRINT_STATUSES, PICKING_STATUSES, LABEL_STATUSES, uniqueOrderIds, isPrintDocumentType, PRINT_MAX_ORDERS,
} from "./print-rules.util.ts";
import { buildPickingList, buildLabelData, formatTk, formatDhakaDate, paymentMethodLabel, formatPickingOrders } from "./print-data.util.ts";

// --------------------------------------------------------------------------------------------------- rules
test("rules: the invoice status list is identical to the one invoices are issued in", () => {
  const src = readFileSync(new URL("../invoices/invoice-snapshot.util.ts", import.meta.url), "utf8");
  const block = src.slice(src.indexOf("INVOICE_ISSUE_STATUSES: OrderStatus[] = ["), src.indexOf("];", src.indexOf("INVOICE_ISSUE_STATUSES: OrderStatus[] = [")));
  const issued = [...block.matchAll(/OrderStatus\.([A-Z_]+)/g)].map((m) => m[1]).sort();
  assert.deepEqual([...INVOICE_PRINT_STATUSES].sort(), issued);
});

test("rules: deleted orders are never printable; offloaded orders only for an ISSUED invoice (12CF-Final)", () => {
  for (const type of ["INVOICE", "PICKING_LIST", "SHIPPING_LABEL"]) {
    assert.equal(classifyPrintable(type, { status: "CONFIRMED", deletedAt: new Date() }).ok, false);
    assert.equal(classifyPrintable(type, { status: "CONFIRMED", deletedAt: new Date(), offloadedAt: new Date(), hasInvoice: true }).ok, false, "deleted wins over offloaded");
    assert.equal(classifyPrintable(type, { status: "CONFIRMED" }).ok, true);
    // offloaded: only an invoice that already exists stays printable (it is an immutable snapshot); documents that need the live items do not
    assert.equal(classifyPrintable(type, { status: "CONFIRMED", offloadedAt: new Date(), hasInvoice: true }).ok, type === "INVOICE");
    assert.equal(classifyPrintable(type, { status: "CONFIRMED", offloadedAt: new Date(), hasInvoice: false }).ok, false);
  }
});

test("rules: per-document status rules", () => {
  assert.equal(classifyPrintable("INVOICE", { status: "PENDING" }).ok, false);
  assert.equal(classifyPrintable("INVOICE", { status: "CANCELLED" }).ok, false, "cancelled with no invoice cannot mint one");
  assert.equal(classifyPrintable("INVOICE", { status: "CANCELLED", hasInvoice: true }).ok, true, "an issued invoice stays printable");
  for (const s of INVOICE_PRINT_STATUSES) assert.equal(classifyPrintable("INVOICE", { status: s }).ok, true, s);
  assert.deepEqual([...PICKING_STATUSES], ["CONFIRMED", "PROCESSING", "READY_TO_SHIP"]);
  for (const s of ["PENDING", "SHIPPED", "COMPLETED", "CANCELLED", "RETURNED", "REFUNDED", "FAILED_DELIVERY"]) {
    assert.equal(classifyPrintable("PICKING_LIST", { status: s }).ok, false, s);
  }
  assert.equal(classifyPrintable("SHIPPING_LABEL", { status: "SHIPPED" }).ok, true);
  assert.equal(classifyPrintable("SHIPPING_LABEL", { status: "COMPLETED" }).ok, false);
  assert.equal(classifyPrintable("SHIPPING_LABEL", { status: "PENDING" }).ok, false);
  assert.deepEqual([...LABEL_STATUSES], ["CONFIRMED", "PROCESSING", "READY_TO_SHIP", "SHIPPED"]);
  const v = classifyPrintable("PICKING_LIST", { status: "COMPLETED" });
  assert.match(v.reason, /Completed/);
});

test("rules: ids are de-duplicated, trimmed and type checked", () => {
  assert.deepEqual(uniqueOrderIds([" a ", "b", "a", "", 5, null, "c"]), ["a", "b", "c"]);
  assert.deepEqual(uniqueOrderIds("nope"), []);
  assert.equal(isPrintDocumentType("INVOICE"), true);
  assert.equal(isPrintDocumentType("invoice"), false);
  assert.equal(PRINT_MAX_ORDERS, 50);
});

// --------------------------------------------------------------------------------------------------- formatting
test("format: taka grouping and Dhaka date", () => {
  assert.equal(formatTk(1234567.5), "1,234,567.50");
  assert.equal(formatTk("293"), "293.00");
  assert.equal(formatTk(null), "0.00");
  assert.equal(formatTk(-19), "-19.00");
  // 18:30 UTC on the 23rd is already the 24th in Dhaka (UTC+6)
  assert.equal(formatDhakaDate("2026-11-23T18:30:00Z"), "24 Nov 2026");
});

test("format: payment method label comes only from real, non-failed payment rows", () => {
  assert.equal(paymentMethodLabel([]), null);
  assert.equal(paymentMethodLabel(undefined), null);
  assert.equal(paymentMethodLabel([{ gateway: "cod", status: "UNPAID" }]), "Cash on delivery");
  assert.equal(paymentMethodLabel([{ gateway: "bkash", status: "PAID" }, { gateway: "cod", status: "UNPAID" }, { gateway: "bkash", status: "PAID" }]), "bKash, Cash on delivery");
  assert.equal(paymentMethodLabel([{ gateway: "bkash", status: "FAILED" }]), null);
  assert.equal(paymentMethodLabel([{ gateway: "SomeNewGateway", status: "PAID" }]), "SomeNewGateway");
});

// --------------------------------------------------------------------------------------------------- picking list
const line = (name, sku, qty, variation = null) => ({ productNameSnapshot: name, skuSnapshot: sku, variationLabelSnapshot: variation, quantity: qty });

test("picking: groups by SKU+variation across orders, sums quantities, keeps order numbers", () => {
  const list = buildPickingList([
    { orderNumber: "B-1", items: [line("Tasbih", "TAS-W", 1), line("Net", "NET", 1)] },
    { orderNumber: "B-2", items: [line("Tasbih", "TAS-W", 4), line("Cap", "CAP", 1, "White")] },
    { orderNumber: "B-3", items: [line("Cap", "CAP", 2, "Black"), line("Cap", "CAP", 1, "White"), line("Tasbih", "TAS-W", 2)] },
  ]);
  const by = Object.fromEntries(list.rows.map((r) => [r.key, r]));
  assert.equal(by["TAS-W|"].totalQty, 7);
  assert.deepEqual(by["TAS-W|"].orders, [{ orderNumber: "B-1", qty: 1 }, { orderNumber: "B-2", qty: 4 }, { orderNumber: "B-3", qty: 2 }]);
  assert.equal(by["CAP|White"].totalQty, 2);
  assert.equal(by["CAP|Black"].totalQty, 2);
  assert.equal(list.skuCount, 4);
  assert.equal(list.unitCount, 1 + 1 + 4 + 1 + 2 + 1 + 2);
  assert.equal(list.orderCount, 3);
  // sorted by SKU
  assert.deepEqual(list.rows.map((r) => r.sku), ["CAP", "CAP", "NET", "TAS-W"]);
  assert.equal(formatPickingOrders(by["TAS-W|"].orders), "B-1, B-2 x4, B-3 x2");
});

test("picking: lines without a SKU group by product name and sort last; the same order twice is merged; zero qty ignored", () => {
  const list = buildPickingList([
    { orderNumber: "B-1", items: [line("Zeta mug", null, 1), line("Zeta mug", null, 2), line("Alpha pen", "AP", 1), line("Ghost", "G", 0)] },
    { orderNumber: "B-2", items: [line("zeta mug", null, 1)] },
  ]);
  assert.deepEqual(list.rows.map((r) => r.name), ["Alpha pen", "Zeta mug"]);
  const zeta = list.rows[1];
  assert.equal(zeta.totalQty, 4);
  assert.deepEqual(zeta.orders, [{ orderNumber: "B-1", qty: 3 }, { orderNumber: "B-2", qty: 1 }]);
});

test("picking: empty input is an empty list", () => {
  assert.deepEqual(buildPickingList([]), { rows: [], orderCount: 0, skuCount: 0, unitCount: 0 });
});

// --------------------------------------------------------------------------------------------------- label
const baseOrder = {
  orderNumber: "BKB-2026-000123", createdAt: "2026-11-23T10:00:00Z", customerName: "Arafat Hossain", customerPhone: "01988550218",
  shippingAddress: "Savar, Dhaka", deliveryZoneNameSnapshot: "Dhaka", courierName: null, trackingNumber: null, trackingUrl: null,
  items: [line("Net", "NET", 1), line("Cap", "CAP", 2)],
};
const sender = { name: "Bikubuy", phone: null, addressLines: [] };
const fits = { qrFits: (t) => t.length <= 213, barcodeFits: (t) => /^[\x20-\x7e]+$/.test(t) };
const mk = (o, extra = {}) => buildLabelData({ order: { ...baseOrder, ...o }, sender, payment: { dueCents: 29300, amountKnown: true }, paymentMethod: "Cash on delivery", ...fits, ...extra });

test("label: with no courier data the barcode is the real ORDER number and no tracking is invented", () => {
  const l = mk({});
  assert.equal(l.barcodeKind, "ORDER");
  assert.equal(l.barcodeValue, "BKB-2026-000123");
  assert.equal(l.qrValue, "BKB-2026-000123");
  assert.equal(l.trackingNumber, null);
  assert.equal(l.courierName, null);
  assert.equal(l.collectAmount, 293);
  assert.equal(l.totalQty, 3);
  assert.equal(l.itemLines, 2);
});

test("label: a stored tracking number drives the barcode, the stored tracking URL drives the QR", () => {
  const l = mk({ trackingNumber: " DEX-BDN-0115315196 ", trackingUrl: "https://courier.example/t/DEX-BDN-0115315196", courierName: "Dex" });
  assert.equal(l.barcodeKind, "TRACKING");
  assert.equal(l.barcodeValue, "DEX-BDN-0115315196");
  assert.equal(l.qrValue, "https://courier.example/t/DEX-BDN-0115315196");
  assert.equal(l.courierName, "Dex");
});

test("label: a tracking value the barcode cannot hold, or a URL that is not http(s)/too long, falls back to real data", () => {
  const l = mk({ trackingNumber: "ট্র্যাক-১", trackingUrl: "javascript:alert(1)" });
  assert.equal(l.barcodeKind, "ORDER");
  assert.equal(l.barcodeValue, "BKB-2026-000123");
  assert.equal(l.qrValue, "BKB-2026-000123");
  const t = mk({ trackingNumber: "T123", trackingUrl: "https://x.example/" + "a".repeat(300) });
  assert.equal(t.qrValue, "T123");
});

test("label: collect amount follows the payment ledger (paid = 0, unknown legacy partial = null)", () => {
  assert.equal(mk({}, { payment: { dueCents: 0, amountKnown: true } }).collectAmount, 0);
  assert.equal(mk({}, { payment: { dueCents: 12345, amountKnown: false } }).collectAmount, null);
});
