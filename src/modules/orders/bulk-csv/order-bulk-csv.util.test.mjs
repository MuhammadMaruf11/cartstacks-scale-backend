import test from "node:test";
import assert from "node:assert/strict";
import {
  BULK_MAX_LINES_PER_ORDER, BULK_MAX_ROWS, TEMPLATE_COLUMNS, parseCsvRecords, parseBulkCsvText, buildBulkOrders,
  parseMoneyCents, skuKey, normalizePlatformKey, cleanPlatformName, templateCsv, sampleCsv, errorReportCsv, failedRowsCsv,
  guardFormula, diffUpdate, finalMoney, creatableStatuses, computeTotalCents, valueForReport, toCsv,
} from "./order-bulk-csv.util.ts";
import { normalizePlatformKey as realKey, cleanPlatformName as realClean } from "../platform/order-platform.util.ts";
import { importSkuKey } from "../import/order-import-sku.util.ts";
import { importCents } from "../import/order-import-financial.util.ts";

const TRANSITIONS = { PENDING: ["CONFIRMED", "CANCELLED"] };
const OPTS = { createStatuses: creatableStatuses(TRANSITIONS) };
const row = (rowNumber, cells) => ({ rowNumber, cells });
const build = (rows) => buildBulkOrders(rows, OPTS);
const errs = (o) => o.errors.map((e) => `${e.row}:${e.field}`);

const goodCreate = (extra = {}) => ({
  operation: "CREATE", platform: "Daraz", platform_order_id: "DRZ-1", customer_name: "Rahim", customer_phone: "01712345678",
  shipping_address: "House 12, Road 5, Dhaka", sku: "TS-RED-M", quantity: "2", unit_price: "450", ...extra,
});

// ------------------------------------------------------------------------------------------------ parity with 11EE / 09
test("helpers agree with the existing platform / sku / money helpers", () => {
  for (const v of ["Daraz", " daraz ", "Facebook  Shop", "facebook_shop", "Da\u0000raz", "", "x\ny", "A".repeat(80)]) {
    assert.equal(normalizePlatformKey(v), realKey(v), JSON.stringify(v));
    assert.equal(cleanPlatformName(v), realClean(v), JSON.stringify(v));
  }
  for (const v of ["ABC", " abc ", "", null, undefined, "Ts-Red"]) assert.equal(skuKey(v), importSkuKey(v));
  for (const [raw, num] of [["0", 0], ["10", 10], ["10.5", 10.5], ["10.50", 10.5], ["1250.99", 1250.99], ["9999999999.99", 9999999999.99]]) {
    assert.equal(parseMoneyCents(raw), importCents(num), raw);
  }
  for (const bad of ["", "1,200", "12.345", "-5", "1e3", "$5", "abc", "10000000000", "10000000000.00", " "]) {
    assert.equal(parseMoneyCents(bad), null, bad);
  }
});

// ------------------------------------------------------------------------------------------------ csv text
test("csv records: quotes, doubled quotes, CRLF/LF/CR, line breaks inside quotes, blank lines kept", () => {
  const r = parseCsvRecords('a,b,c\r\n1,"x, ""y""",3\n\n4,"two\nlines",6\r7,8,9\n');
  assert.deepEqual(r, [["a", "b", "c"], ["1", 'x, "y"', "3"], [""], ["4", "two\nlines", "6"], ["7", "8", "9"]]);
  assert.deepEqual(parseCsvRecords("a,b"), [["a", "b"]]);
  assert.deepEqual(parseCsvRecords("a,\n"), [["a", ""]]);
  assert.deepEqual(parseCsvRecords(""), []);
});

test("csv records: stray / unterminated quotes are rejected with a row number and never echo content", () => {
  assert.throws(() => parseCsvRecords('a,b\n1,x"y\n'), /Row 2 has a stray quote/);
  assert.throws(() => parseCsvRecords('a,b\n1,"xy"z\n'), /Row 2 has text after a closing quote/);
  assert.throws(() => parseCsvRecords('a,b\n1,"never closed\n3,4\n'), /starts on row 2 is never closed/);
});

test("bulk csv: BOM stripped, headers normalised, original row numbers kept (blank lines count)", () => {
  const f = parseBulkCsvText("\uFEFFOperation, Platform ,Platform Order ID\r\n\r\nCREATE,Daraz,A1\r\n\r\nDELETE,Bikubuy,B2\r\n");
  assert.deepEqual(f.headers, ["operation", "platform", "platform_order_id"]);
  assert.deepEqual(f.rows.map((r) => r.rowNumber), [3, 5]);
  assert.equal(f.rows[0].cells.platform_order_id, "A1");
});

test("bulk csv: structural problems are named", () => {
  assert.throws(() => parseBulkCsvText("platform\nDaraz\n"), /Missing required column\(s\): operation/);
  assert.throws(() => parseBulkCsvText("operation,operation,platform\nCREATE,CREATE,x\n"), /Duplicate column "operation"/);
  assert.throws(() => parseBulkCsvText("operation,platform\n"), /at least one data row/);
  assert.throws(() => parseBulkCsvText("operation,platform\nCREATE,Daraz\nCREATE,Daraz,extra\n"), /Row 3 has 3 column\(s\) but the header has 2/);
  const big = "operation,platform\n" + "CREATE,Daraz\n".repeat(BULK_MAX_ROWS + 1);
  assert.throws(() => parseBulkCsvText(big), /limit is 5000 rows/);
  assert.deepEqual(parseBulkCsvText("operation,platform,notes,import_error\nCREATE,Daraz,x,y\n").unknownColumns, ["notes"]);
});

// ------------------------------------------------------------------------------------------------ template / sample
test("template is the header only; sample parses, groups and is internally consistent", () => {
  assert.equal(templateCsv(), "\uFEFF" + TEMPLATE_COLUMNS.join(",") + "\r\n");
  const f = parseBulkCsvText(sampleCsv());
  assert.deepEqual(f.headers, [...TEMPLATE_COLUMNS]);
  assert.deepEqual(f.unknownColumns, []);
  const orders = build(f.rows);
  assert.equal(orders.length, 5);
  assert.deepEqual(orders.map((o) => o.operation), ["CREATE", "CREATE", "UPDATE", "UPDATE", "DELETE"]);
  assert.deepEqual(orders.map((o) => o.rows.length), [2, 1, 1, 2, 1]);
  for (const o of orders) assert.deepEqual(o.errors, [], `${o.platformName} ${o.platformOrderId ?? o.orderNumber}: ${JSON.stringify(o.errors)}`);
  const daraz = orders[0];
  assert.equal(daraz.lines.length, 2);
  assert.equal(daraz.declaredTotalCents, 118000); // 1200 - 100 + 60 + 20
  assert.equal(orders[1].customerName, "করিম হোসেন");
  assert.equal(orders[1].shippingAddress, 'Village: Char "Kuri", Post: Ghior\nManikganj');
});

// ------------------------------------------------------------------------------------------------ cell errors
test("every cell problem names the row and the column", () => {
  const o = build([row(2, goodCreate({ quantity: "2.5", unit_price: "1,200", customer_phone: "abc", status: "DONE", payment_status: "paid-ish", discount: "-5" }))])[0];
  const got = new Set(errs(o));
  for (const k of ["2:quantity", "2:unit_price", "2:customer_phone", "2:status", "2:payment_status", "2:discount"]) assert.ok(got.has(k), k);
  assert.ok(o.errors.every((e) => e.row === 2 && e.field && e.message.length > 5));
});

test("operation / platform / identity are required and checked", () => {
  assert.deepEqual(errs(build([row(2, goodCreate({ operation: "" }))])[0]), ["2:operation"]);
  assert.ok(errs(build([row(2, goodCreate({ operation: "UPSERT" }))])[0]).includes("2:operation"));
  assert.ok(errs(build([row(2, goodCreate({ platform: "" }))])[0]).includes("2:platform"));
  assert.ok(errs(build([row(2, goodCreate({ platform: "a" }))])[0]).includes("2:platform"));
  assert.ok(errs(build([row(2, goodCreate({ platform_order_id: "" }))])[0]).includes("2:platform_order_id"));
  assert.ok(errs(build([row(2, goodCreate({ platform_order_id: "x".repeat(121) }))])[0]).includes("2:platform_order_id")); // no silent truncation
});

test("lower-case operation / status words are accepted; ids keep their case", () => {
  const o = build([row(2, goodCreate({ operation: "create", status: "pending", payment_status: "unpaid", platform_order_id: "AbC-1" }))])[0];
  assert.deepEqual(o.errors, []);
  assert.equal(o.operation, "CREATE");
  assert.equal(o.platformOrderId, "AbC-1");
  assert.notEqual(
    build([row(2, goodCreate({ platform_order_id: "AbC" })), row(3, goodCreate({ platform_order_id: "abc" }))]).length, 1);
});

// ------------------------------------------------------------------------------------------------ grouping
test("rows of one order are grouped, order cells may be blank on later rows, a different value is an error on that row", () => {
  const rows = [
    row(2, goodCreate()),
    row(3, goodCreate({ customer_name: "", customer_phone: "", shipping_address: "", sku: "CAP-1", quantity: "1", unit_price: "300" })),
    row(4, goodCreate({ platform: "daraz", sku: "MUG-1", quantity: "1", unit_price: "100", customer_name: "Someone Else" })),
  ];
  const orders = build(rows);
  assert.equal(orders.length, 1);
  assert.deepEqual(orders[0].rows, [2, 3, 4]);
  assert.equal(orders[0].lines.length, 3);
  assert.deepEqual(errs(orders[0]), ["4:customer_name"]);
  assert.match(orders[0].errors[0].message, /differs from row 2/);
});

test("different orders stay separate; a mixed operation inside one order is an error", () => {
  const orders = build([row(2, goodCreate()), row(3, goodCreate({ platform_order_id: "DRZ-2" }))]);
  assert.equal(orders.length, 2);
  const mixed = build([row(2, goodCreate()), row(3, goodCreate({ operation: "UPDATE", sku: "B", quantity: "1", unit_price: "1" }))])[0];
  assert.ok(errs(mixed).includes("3:operation"));
});

test("the same SKU twice in one order (case-insensitive) is rejected on the later row", () => {
  const o = build([row(2, goodCreate()), row(3, goodCreate({ sku: " ts-red-m " }))])[0];
  assert.deepEqual(errs(o), ["3:sku"]);
  assert.match(o.errors[0].message, /already on row 2/);
});

test(`an order is limited to ${BULK_MAX_LINES_PER_ORDER} item rows`, () => {
  const rows = [];
  for (let i = 0; i < BULK_MAX_LINES_PER_ORDER + 1; i++) rows.push(row(2 + i, goodCreate({ sku: `S${i}`, quantity: "1", unit_price: "1" })));
  const o = build(rows)[0];
  assert.equal(o.lines.length, BULK_MAX_LINES_PER_ORDER);
  assert.deepEqual(errs(o), [`${2 + BULK_MAX_LINES_PER_ORDER}:sku`]);
});

// ------------------------------------------------------------------------------------------------ CREATE rules
test("CREATE: required cells, blank order_number, Bikubuy and non-creatable statuses are rejected", () => {
  const o = build([row(2, { operation: "CREATE", platform: "Daraz", platform_order_id: "X1" })])[0];
  for (const k of ["2:customer_name", "2:customer_phone", "2:shipping_address", "2:sku"]) assert.ok(errs(o).includes(k), k);
  assert.ok(errs(build([row(2, goodCreate({ order_number: "BK-1" }))])[0]).includes("2:order_number"));
  assert.ok(errs(build([row(2, goodCreate({ platform: "Bikubuy" }))])[0]).includes("2:platform"));
  const s = build([row(2, goodCreate({ status: "COMPLETED" }))])[0];
  assert.ok(errs(s).includes("2:status"));
  assert.match(s.errors.find((e) => e.field === "status").message, /PENDING or CONFIRMED or CANCELLED/);
  assert.deepEqual(build([row(2, goodCreate({ status: "CONFIRMED" }))])[0].errors, []);
});

test("CREATE money: discount above subtotal and a wrong order_total are rejected, platform fee counts into the total", () => {
  assert.ok(errs(build([row(2, goodCreate({ discount: "901" }))])[0]).includes("2:discount"));
  assert.deepEqual(build([row(2, goodCreate({ discount: "100", delivery_charge: "60", platform_fee: "20", order_total: "880" }))])[0].errors, []);
  const bad = build([row(2, goodCreate({ discount: "100", delivery_charge: "60", order_total: "880" }))])[0]; // fee omitted -> 860
  assert.deepEqual(errs(bad), ["2:order_total"]);
  assert.match(bad.errors[0].message, /computed total 860\.00/);
  assert.deepEqual(computeTotalCents([{ quantity: 3, unitPriceCents: 1999 }], 0, 0, 0), { subtotalCents: 5997, totalCents: 5997 });
});

// ------------------------------------------------------------------------------------------------ UPDATE / DELETE rules
test("UPDATE: item cells need sku + quantity + unit_price; detail-only rows are fine", () => {
  assert.deepEqual(build([row(2, { operation: "UPDATE", platform: "Daraz", platform_order_id: "X", status: "CONFIRMED" })])[0].errors, []);
  const o = build([row(2, { operation: "UPDATE", platform: "Daraz", platform_order_id: "X", quantity: "3" })])[0];
  assert.deepEqual(errs(o).sort(), ["2:sku", "2:unit_price"]);
  const items = build([row(2, { operation: "UPDATE", platform: "Daraz", platform_order_id: "X", sku: "A", quantity: "1", unit_price: "5" })])[0];
  assert.equal(items.itemsGiven, true);
  assert.equal(build([row(2, { operation: "UPDATE", platform: "Daraz", platform_order_id: "X", status: "CONFIRMED" })])[0].itemsGiven, false);
});

test("UPDATE [clear] only clears email; blank keeps", () => {
  const o = build([row(2, { operation: "UPDATE", platform: "Daraz", platform_order_id: "X", customer_email: "[clear]" })])[0];
  assert.equal(o.customerEmail, null);
  assert.equal(build([row(2, { operation: "UPDATE", platform: "Daraz", platform_order_id: "X", customer_email: "" })])[0].customerEmail, undefined);
});

test("DELETE: only identity and delete_reason may be filled; one row per order", () => {
  assert.deepEqual(build([row(2, { operation: "DELETE", platform: "Bikubuy", order_number: "BK-1", delete_reason: "dup" })])[0].errors, []);
  const o = build([row(2, { operation: "DELETE", platform: "Bikubuy", order_number: "BK-1", customer_name: "A B", sku: "S", status: "CANCELLED" })])[0];
  assert.deepEqual(errs(o).sort(), ["2:customer_name", "2:sku", "2:status"]);
  const two = build([row(2, { operation: "DELETE", platform: "Bikubuy", order_number: "BK-1" }), row(3, { operation: "DELETE", platform: "Bikubuy", order_number: "BK-1" })])[0];
  assert.deepEqual(errs(two), ["3:operation"]);
});

test("Bikubuy identity: platform_order_id is the order number; both given must agree", () => {
  const a = build([row(2, { operation: "UPDATE", platform: "Bikubuy", order_number: "BK-9", status: "CONFIRMED" })])[0];
  assert.equal(a.orderNumber, "BK-9");
  assert.equal(a.platformOrderId, "BK-9");
  const b = build([row(2, { operation: "UPDATE", platform: "Bikubuy", platform_order_id: "BK-9", status: "CONFIRMED" })])[0];
  assert.equal(b.orderNumber, "BK-9");
  const c = build([row(2, { operation: "UPDATE", platform: "Bikubuy", platform_order_id: "BK-1", order_number: "BK-2", status: "CONFIRMED" })])[0];
  assert.ok(errs(c).includes("2:platform_order_id"));
  assert.ok(errs(build([row(2, { operation: "UPDATE", platform: "Bikubuy", status: "CONFIRMED" })])[0]).includes("2:platform_order_id"));
});

test("a row with no identity is its own order and is reported (not merged into the previous one)", () => {
  const orders = build([row(2, goodCreate()), row(3, goodCreate({ platform_order_id: "" }))]);
  assert.equal(orders.length, 2);
  assert.ok(errs(orders[1]).includes("3:platform_order_id"));
});

// ------------------------------------------------------------------------------------------------ diff
const live = () => ({
  customerName: "A", customerPhone: "01700000000", customerEmail: null, shippingAddress: "Old address 1", status: "PENDING",
  paymentStatus: "UNPAID", paymentMethod: null, discountCents: 0, deliveryCents: 6000, platformFeeCents: 2000, totalCents: 0,
  items: [{ variationId: "v1", quantity: 2, unitPriceCents: 45000 }],
});
test("diff reports only real changes and never copies customer values", () => {
  const o = build([row(2, { operation: "UPDATE", platform: "Daraz", platform_order_id: "X", shipping_address: "New address 22", status: "CONFIRMED", payment_status: "PAID", delivery_charge: "60" })])[0];
  const d = diffUpdate(live(), o, null);
  assert.deepEqual(d.detailFields, ["shipping_address"]);
  assert.deepEqual(d.moneyFields, []); // delivery 60.00 == 6000 cents: unchanged
  assert.deepEqual(d.statusChange, { from: "PENDING", to: "CONFIRMED" });
  assert.deepEqual(d.paymentChange, { from: "UNPAID", to: "PAID" });
  assert.ok(!JSON.stringify(d.changes).includes("New address"));
  assert.ok(d.changes.find((c) => c.field === "shipping_address").masked);
});
test("diff: identical item list (any order) is no change; different quantity / price / variation is", () => {
  const o = build([row(2, { operation: "UPDATE", platform: "Daraz", platform_order_id: "X", sku: "A", quantity: "2", unit_price: "450" })])[0];
  assert.deepEqual(diffUpdate(live(), o, [{ variationId: "v1", quantity: 2, unitPriceCents: 45000 }]).moneyFields, []);
  assert.deepEqual(diffUpdate(live(), o, [{ variationId: "v1", quantity: 3, unitPriceCents: 45000 }]).moneyFields, ["items"]);
  assert.deepEqual(diffUpdate(live(), o, [{ variationId: "v2", quantity: 2, unitPriceCents: 45000 }]).moneyFields, ["items"]);
});
test("final money keeps the platform fee of the live order", () => {
  const f = finalMoney({ discountCents: 0, deliveryCents: 6000, platformFeeCents: 2000 }, { discountCents: 10000 }, [{ quantity: 2, unitPriceCents: 45000 }]);
  assert.deepEqual(f, { discountCents: 10000, deliveryCents: 6000, platformFeeCents: 2000, subtotalCents: 90000, totalCents: 90000 - 10000 + 6000 + 2000 });
});

// ------------------------------------------------------------------------------------------------ csv writing
test("formula guard, error report and failed-rows round trip", () => {
  assert.equal(guardFormula("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(guardFormula("-5"), "-5");
  assert.equal(guardFormula("+8801712345678"), "+8801712345678");
  assert.equal(guardFormula("@x"), "'@x");
  const rep = errorReportCsv([
    { row: 7, order: "Daraz / D-2", operation: "CREATE", outcome: "INVALID", field: "sku", reason: 'SKU "X" does not match', value: "=BAD" },
    { row: 3, order: "Daraz / D-1", operation: "CREATE", outcome: "INVALID", field: "quantity", reason: "quantity must be a whole number", value: "2.5" },
  ]);
  const lines = rep.replace("\uFEFF", "").trim().split("\r\n");
  assert.equal(lines[0], "row_number,order,operation,outcome,field,reason,value");
  assert.ok(lines[1].startsWith("3,Daraz / D-1")); // sorted by row
  assert.ok(lines[2].includes("'=BAD"));
  assert.equal(valueForReport("customer_phone", { customer_phone: "0171" }), null); // customer data never echoed
  assert.equal(valueForReport("quantity", { quantity: "2.5" }), "2.5");

  const failed = failedRowsCsv([{ cells: { operation: "CREATE", platform: "Daraz", platform_order_id: "D-1", quantity: "2.5", shipping_address: "A, \"b\"\nc" }, message: "row 3 quantity: must be whole" }]);
  const back = parseBulkCsvText(failed); // import_error is accepted and ignored on upload
  assert.deepEqual(back.unknownColumns, []);
  assert.equal(back.rows[0].cells.shipping_address, 'A, "b"\nc');
  assert.equal(back.rows[0].cells.import_error, "row 3 quantity: must be whole");
  assert.equal(toCsv(["a"], [{ a: "x,y" }]).trim(), "\uFEFFa\r\n\"x,y\"".trim());
});
