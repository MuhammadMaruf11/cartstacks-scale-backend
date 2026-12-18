// PHASE 11EK - the CSV bulk-order rules run end to end WITHOUT a database: file text -> parseBulkCsvText -> buildBulkOrders ->
// planAll (the exact functions OrderBulkCsvService calls for preview, re-validation and the pre-execution check). Only the
// database READ is replaced by in-memory rows. Run: node --test src/modules/orders/bulk-csv/order-bulk-csv.plan.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  TEMPLATE_COLUMNS, FIELD_GUIDE, REQUIRED_HEADER_COLUMNS, BulkFileError, buildBulkOrders, buildSampleRows, creatableStatuses,
  illustrativeCsv, parseBulkCsvText, sampleCsv, templateCsv,
} from "./order-bulk-csv.util.ts";
import { indexExistingOrders, pickSampleVariations, planAll } from "./order-bulk-csv.plan.ts";
import { ALLOWED_STATUS_TRANSITIONS } from "../order-stock-policy.util.ts";
import { buildSkuIndex, distinctImportSkus } from "../import/order-import-sku.util.ts";

// ---------------------------------------------------------------------------------------------- the fake "database"
const CATALOGUE = [
  { id: "v1", sku: "TS-RED-M", price: 450, salePrice: null, productId: "p1", product: { id: "p1", name: "T-shirt" } },
  { id: "v2", sku: "CAP-01", price: 300, salePrice: 280, productId: "p2", product: { id: "p2", name: "Cap" } },
  { id: "v3", sku: "MUG-WHT-STD", price: 199.5, salePrice: null, productId: "p3", product: { id: "p3", name: "Mug" } },
  { id: "v4", sku: "SHOE-BLU-42", price: 2800, salePrice: null, productId: "p4", product: { id: "p4", name: "Shoe" } },
];
const ALL_PERMS = [
  "orders.import", "orders.update", "orders.edit_pricing", "orders.delete", "orders.process", "orders.cancel", "orders.ship",
  "orders.deliver", "orders.return", "orders.refund",
];

/** Mirrors OrderBulkCsvService.loadContext after its database reads (same exported helpers, same shapes). */
function context(orders, { variations = CATALOGUE, existing = [], platforms = [], perms = ALL_PERMS } = {}) {
  const wanted = distinctImportSkus(orders.filter((o) => o.operation !== "DELETE").flatMap((o) => o.lines.map((l) => l.sku)));
  const skuIndex = buildSkuIndex(variations, wanted);
  return {
    perms: new Set(perms),
    platformsByKey: new Map(platforms.map((p) => [p.key, p])),
    ...indexExistingOrders(existing),
    skuIndex,
    labels: new Map(),
  };
}
const OPTS = { createStatuses: creatableStatuses(ALLOWED_STATUS_TRANSITIONS) };

/** The whole preview computation for a CSV text. */
function preview(text, env = {}) {
  const parsed = parseBulkCsvText(text);
  const orders = buildBulkOrders(parsed.rows, OPTS);
  const planned = planAll(orders, context(orders, env));
  return { parsed, orders, planned };
}
const csv = (rows) => {
  const q = (v) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [TEMPLATE_COLUMNS.join(","), ...rows.map((r) => TEMPLATE_COLUMNS.map((c) => q(r[c] ?? "")).join(","))].join("\r\n") + "\r\n";
};
const problems = (planned) => planned.flatMap((p) => p.errors.map((e) => `${e.row}:${e.field}`));

const existingThirdParty = (extra = {}) => ({
  id: "o-3p", orderNumber: "BK-000321", status: "PENDING", paymentStatus: "UNPAID", deletedAt: null, importSource: "Daraz",
  externalOrderId: "DRZ-100199", platformId: "pl-daraz", platformOrderId: "DRZ-100199", creationChannel: "CSV_IMPORT", sourceName: "Daraz",
  customerName: "Old Name", customerPhone: "01700000000", customerEmail: null, shippingAddress: "Old address, Dhaka",
  discountAmount: 0, deliveryCharge: 60, platformFee: 0, total: 960, paymentMethodSnapshot: "Cash on delivery",
  items: [{ productVariationId: "v1", quantity: 2, unitPrice: 450 }], invoice: null, _count: { payments: 0 }, ...extra,
});
const existingWebsite = (extra = {}) => ({
  id: "o-web", orderNumber: "BK-000187", status: "CANCELLED", paymentStatus: "UNPAID", deletedAt: null, importSource: null,
  externalOrderId: null, platformId: null, platformOrderId: null, creationChannel: "WEBSITE", sourceName: null,
  customerName: "Web Customer", customerPhone: "01811111111", customerEmail: null, shippingAddress: "Web address, Dhaka",
  discountAmount: 0, deliveryCharge: 60, platformFee: 0, total: 510, paymentMethodSnapshot: "cod",
  items: [{ productVariationId: "v1", quantity: 1, unitPrice: 450 }], invoice: null, _count: { payments: 0 }, ...extra,
});

const STAMP = "2611221030";
const sampleText = () => sampleCsv(pickSampleVariations(CATALOGUE), STAMP);

// ---------------------------------------------------------------------------------------------- template
test("template: exactly the supported columns, every CREATE-required field present, guide covers every column", () => {
  const header = templateCsv().replace(/^\uFEFF/, "").trim().split(/\r?\n/)[0].split(",");
  assert.deepEqual(header, [...TEMPLATE_COLUMNS]);
  for (const c of REQUIRED_HEADER_COLUMNS) assert.ok(header.includes(c), `${c} missing from template`);
  const createRequired = FIELD_GUIDE.filter((f) => f.required === "always" || f.required === "create").map((f) => f.column);
  for (const c of ["operation", "platform", "platform_order_id", "customer_name", "customer_phone", "shipping_address", "sku", "quantity", "unit_price"]) {
    assert.ok(createRequired.includes(c), `${c} must be documented as required`);
    assert.ok(header.includes(c));
  }
  assert.deepEqual([...FIELD_GUIDE.map((f) => f.column)].sort(), [...TEMPLATE_COLUMNS].sort());
  // the template itself uploads as "needs a data row", never as an accepted empty import
  assert.throws(() => parseBulkCsvText(templateCsv()), BulkFileError);
});

// ---------------------------------------------------------------------------------------------- sample
test("downloadable sample: parses, every order is VALID through the real planner, nothing skipped, totals agree", () => {
  const { parsed, orders, planned } = preview(sampleText());
  assert.equal(parsed.unknownColumns.length, 0);
  assert.equal(orders.length, 3);
  assert.deepEqual(problems(planned), [], JSON.stringify(planned.flatMap((p) => p.errors)));
  assert.ok(planned.every((p) => p.status === "VALID"));
  assert.ok(planned.every((p) => p.order.operation === "CREATE"));
  // every physical row belongs to exactly one planned order (no row silently dropped)
  const rowsPlanned = planned.flatMap((p) => p.order.rows).sort((a, b) => a - b);
  assert.deepEqual(rowsPlanned, parsed.rows.map((r) => r.rowNumber));
  // order 1: 2 x 280 (sale price) + 1 x 199.50?  -> computed by the same cents rules the importer uses
  const first = planned[0];
  assert.equal(first.summary.itemCount, 2);
  assert.ok(Number(first.summary.total) > 0);
  assert.equal(first.summary.status, "PENDING");
  assert.equal(first.summary.paymentStatus, "UNPAID");
  // platforms are new in an empty database: reported as a warning, not an error
  assert.ok(planned.some((p) => p.warnings.some((w) => /is new and will be created/.test(w))));
});

test("downloadable sample: every sample SKU is a real catalogue SKU, prices come from the catalogue, ids are unique per download", () => {
  const picked = pickSampleVariations(CATALOGUE);
  assert.equal(picked.length, 3);
  for (const v of picked) assert.ok(CATALOGUE.some((c) => c.sku === v.sku));
  assert.equal(picked.find((v) => v.sku === "CAP-01").price, 280, "sale price is preferred when set");
  const a = buildSampleRows(picked, "2611221030").map((r) => r.platform_order_id);
  const b = buildSampleRows(picked, "2611221031").map((r) => r.platform_order_id);
  assert.equal(new Set(a).size, 3);
  assert.ok(a.every((id) => !b.includes(id)), "a second download must not collide with the first");
});

test("downloadable sample works with a one-product catalogue and refuses to invent SKUs for an empty one", () => {
  const one = pickSampleVariations([CATALOGUE[0]]);
  const { planned } = preview(sampleCsv(one, STAMP), { variations: [CATALOGUE[0]] });
  assert.deepEqual(problems(planned), []);
  assert.deepEqual(buildSampleRows([], STAMP), []);
  assert.deepEqual(pickSampleVariations([]), []);
});

test("sample: ambiguous (case-twin) or blank SKUs are never offered", () => {
  const rows = [
    { id: "a", sku: "ABC", price: 10 }, { id: "b", sku: "abc", price: 10 }, { id: "c", sku: "", price: 10 }, { id: "d", sku: "OK-1", price: 10 },
  ];
  assert.deepEqual(pickSampleVariations(rows).map((v) => v.sku), ["OK-1"]);
});

test("the old static example rows are NOT a valid file on a real catalogue (that is why they are not served as the sample)", () => {
  const { planned } = preview(illustrativeCsv(), { variations: CATALOGUE });
  assert.ok(planned.some((p) => p.status === "INVALID"), "illustrative UPDATE/DELETE rows reference orders that do not exist");
});

// ---------------------------------------------------------------------------------------------- CREATE
test("duplicate detection: same platform + platform_order_id as an existing order (any letter case) is rejected with the order number", () => {
  const ids = buildSampleRows(pickSampleVariations(CATALOGUE), STAMP).map((r) => r.platform_order_id);
  const dup = existingThirdParty({ importSource: "daraz", externalOrderId: ids[0], platformOrderId: ids[0], orderNumber: "BK-000900" });
  const { planned } = preview(sampleText(), { existing: [dup] });
  const bad = planned.filter((p) => p.status === "INVALID");
  assert.equal(bad.length, 1);
  assert.match(bad[0].errors[0].message, /Already exists as order BK-000900/);
  assert.equal(bad[0].errors[0].field, "platform_order_id");
  assert.equal(planned.filter((p) => p.status === "VALID").length, 2, "the other orders are unaffected");
});

test("duplicate detection: a soft-deleted order still blocks the id and says so", () => {
  const ids = buildSampleRows(pickSampleVariations(CATALOGUE), STAMP).map((r) => r.platform_order_id);
  const dup = existingThirdParty({ externalOrderId: ids[0], platformOrderId: ids[0], deletedAt: new Date() });
  const { planned } = preview(sampleText(), { existing: [dup] });
  assert.match(planned[0].errors[0].message, /\(deleted\)/);
});

test("duplicate inside one file: same platform + id with different customers is reported on the row, never merged silently", () => {
  const base = { operation: "CREATE", platform: "Daraz", platform_order_id: "DRZ-1", customer_phone: "01712345678", shipping_address: "House 1, Dhaka", sku: "TS-RED-M", quantity: "1", unit_price: "450" };
  const { planned } = preview(csv([{ ...base, customer_name: "Rahim" }, { ...base, customer_name: "Karim" }]));
  assert.equal(planned.length, 1);
  assert.equal(planned[0].status, "INVALID");
  assert.ok(planned[0].errors.some((e) => e.field === "customer_name" && e.row === 3), JSON.stringify(planned[0].errors));
});

test("invalid SKU: reported on the exact row and column with a plain reason", () => {
  const text = sampleText().replace("CAP-01", "NO-SUCH-SKU");
  const { planned } = preview(text);
  const errs = planned.flatMap((p) => p.errors).filter((e) => e.field === "sku");
  assert.equal(errs.length, 1);
  assert.match(errs[0].message, /SKU "NO-SUCH-SKU" does not match any Bikubuy product variation/);
  assert.ok(Number.isInteger(errs[0].row) && errs[0].row >= 2);
  assert.equal(planned.filter((p) => p.status === "INVALID").length, 1);
});

test("invalid SKU: case-twin variations are ambiguous and rejected, not guessed", () => {
  const twins = [...CATALOGUE, { id: "v9", sku: "cap-01", price: 1, productId: "p9", product: { id: "p9", name: "Cap 2" } }];
  const { planned } = preview(sampleText(), { variations: twins });
  assert.ok(planned.flatMap((p) => p.errors).some((e) => e.field === "sku" && /more than one/.test(e.message)));
});

test("missing fields: every missing required cell is its own row-level error", () => {
  const { planned } = preview(csv([{ operation: "CREATE", platform: "Daraz", platform_order_id: "DRZ-9", sku: "TS-RED-M" }]));
  const fields = planned[0].errors.map((e) => e.field);
  for (const f of ["customer_name", "customer_phone", "shipping_address", "quantity", "unit_price"]) assert.ok(fields.includes(f), `${f} not reported: ${fields}`);
  assert.equal(planned[0].status, "INVALID");
  assert.ok(planned[0].errors.every((e) => e.row === 2 && typeof e.message === "string" && e.message.length > 5));
});

test("missing identity / operation / platform are reported, and bad values name the column", () => {
  const { planned } = preview(csv([
    { platform: "Daraz", platform_order_id: "A-1", customer_name: "X Y", customer_phone: "01712345678", shipping_address: "House 1, Dhaka", sku: "TS-RED-M", quantity: "1", unit_price: "450" },
    { operation: "CREATE", platform_order_id: "A-2", customer_name: "X Y", customer_phone: "01712345678", shipping_address: "House 1, Dhaka", sku: "TS-RED-M", quantity: "1", unit_price: "450" },
    { operation: "CREATE", platform: "Daraz", customer_name: "X Y", customer_phone: "01712345678", shipping_address: "House 1, Dhaka", sku: "TS-RED-M", quantity: "1", unit_price: "450" },
    { operation: "CREATE", platform: "Daraz", platform_order_id: "A-4", customer_name: "X Y", customer_phone: "abc", customer_email: "nope", shipping_address: "House 1, Dhaka", sku: "TS-RED-M", quantity: "0", unit_price: "4,50" },
  ]));
  const all = problems(planned);
  assert.ok(all.includes("2:operation"));
  assert.ok(all.includes("3:platform"));
  assert.ok(all.includes("4:platform_order_id"));
  for (const f of ["customer_phone", "customer_email", "quantity", "unit_price"]) assert.ok(all.includes(`5:${f}`), `5:${f} in ${all}`);
  assert.ok(planned.every((p) => p.status === "INVALID"), "nothing is imported when it is invalid");
});

test("order_total that disagrees with the items is reported, not trusted", () => {
  const text = sampleText().replace(/,\d+(\.\d+)?,Cash on delivery,UNPAID,PENDING/, ",1,Cash on delivery,UNPAID,PENDING");
  const { planned } = preview(text);
  assert.ok(planned.flatMap((p) => p.errors).some((e) => e.field === "order_total"));
});

test("website orders cannot be created from CSV (stock and coupon rules): a clear row error", () => {
  const { planned } = preview(csv([{ operation: "CREATE", platform: "Bikubuy", order_number: "BK-1", customer_name: "X Y", customer_phone: "01712345678", shipping_address: "House 1, Dhaka", sku: "TS-RED-M", quantity: "1", unit_price: "450" }]));
  assert.ok(planned[0].errors.some((e) => e.field === "platform" && /Website orders come from checkout/.test(e.message)));
});

test("permissions are checked per row: without orders.import the row is refused with the permission named", () => {
  const { planned } = preview(sampleText(), { perms: [] });
  assert.ok(planned.every((p) => p.status === "INVALID" && p.errors.some((e) => /orders\.import/.test(e.message))));
});

test("file-level problems throw BulkFileError instead of importing something partial", () => {
  assert.throws(() => parseBulkCsvText("platform,sku\r\nDaraz,X\r\n"), /Missing required column\(s\): operation/);
  assert.throws(() => parseBulkCsvText("operation,platform\r\nCREATE,Daraz,EXTRA\r\n"), /has 3 column\(s\) but the header has 2/);
  assert.throws(() => parseBulkCsvText("operation,platform,platform\r\n"), /Duplicate column/);
  assert.throws(() => parseBulkCsvText(""), BulkFileError);
});

// ---------------------------------------------------------------------------------------------- UPDATE
test("UPDATE a third-party order: only the filled cells change, with a readable change list", () => {
  const { planned } = preview(csv([{ operation: "UPDATE", platform: "Daraz", platform_order_id: "DRZ-100199", shipping_address: "Flat 4B, 22 Lake Road, Sylhet" }]), { existing: [existingThirdParty()] });
  assert.equal(planned[0].status, "VALID");
  assert.deepEqual(problems(planned), []);
  assert.ok(planned[0].changes.length >= 1);
  assert.equal(planned[0].summary.orderNumber, "BK-000321");
});

test("UPDATE that changes nothing is UNCHANGED (reported, not silently skipped)", () => {
  const { planned } = preview(csv([{ operation: "UPDATE", platform: "Daraz", platform_order_id: "DRZ-100199", customer_name: "Old Name" }]), { existing: [existingThirdParty()] });
  assert.equal(planned[0].status, "UNCHANGED");
  assert.ok(planned[0].warnings.some((w) => /No changes/.test(w)));
});

test("UPDATE replaces the item list of a third-party order and re-checks the money", () => {
  const rows = [
    { operation: "UPDATE", platform: "Daraz", order_number: "BK-000321", sku: "SHOE-BLU-42", quantity: "1", unit_price: "2800" },
    { operation: "UPDATE", platform: "Daraz", order_number: "BK-000321", sku: "CAP-01", quantity: "2", unit_price: "300" },
  ];
  const { planned } = preview(csv(rows), { existing: [existingThirdParty()] });
  assert.equal(planned[0].status, "VALID", JSON.stringify(planned[0].errors));
  assert.equal(planned[0].resolved.length, 2);
  // needs orders.edit_pricing: without it the row is refused
  const denied = preview(csv(rows), { existing: [existingThirdParty()], perms: ["orders.import", "orders.update"] }).planned[0];
  assert.equal(denied.status, "INVALID");
  assert.ok(denied.errors.some((e) => /orders\.edit_pricing/.test(e.message)));
});

test("UPDATE of an order that does not exist / belongs to another platform / is deleted names the problem", () => {
  const ex = [existingThirdParty(), existingThirdParty({ id: "o-del", orderNumber: "BK-000500", externalOrderId: "DRZ-DEL", platformOrderId: "DRZ-DEL", deletedAt: new Date() })];
  const { planned } = preview(csv([
    { operation: "UPDATE", platform: "Daraz", platform_order_id: "NOPE-1", status: "CONFIRMED" },
    { operation: "UPDATE", platform: "Facebook Shop", order_number: "BK-000321", status: "CONFIRMED" },
    { operation: "UPDATE", platform: "Daraz", platform_order_id: "DRZ-DEL", status: "CONFIRMED" },
  ]), { existing: ex });
  assert.match(planned[0].errors[0].message, /No order found for Daraz order id "NOPE-1"/);
  assert.match(planned[1].errors[0].message, /belongs to platform "Daraz", not "Facebook Shop"/);
  assert.match(planned[2].errors[0].message, /was deleted and cannot be changed/);
});

test("UPDATE status: allowed edge passes, impossible edge is refused with the allowed list", () => {
  const ok = preview(csv([{ operation: "UPDATE", platform: "Daraz", platform_order_id: "DRZ-100199", status: "CONFIRMED", payment_status: "PAID" }]), { existing: [existingThirdParty()] }).planned[0];
  assert.equal(ok.status, "VALID", JSON.stringify(ok.errors));
  const bad = preview(csv([{ operation: "UPDATE", platform: "Daraz", platform_order_id: "DRZ-100199", status: "SHIPPED" }]), { existing: [existingThirdParty()] }).planned[0];
  assert.match(bad.errors[0].message, /Cannot move an order from PENDING to SHIPPED/);
});

test("UPDATE of a Bikubuy website order: items / prices / platform fee are refused in bulk, details allowed", () => {
  const web = existingWebsite({ status: "PENDING" });
  const items = preview(csv([{ operation: "UPDATE", platform: "Bikubuy", order_number: "BK-000187", sku: "CAP-01", quantity: "1", unit_price: "300" }]), { existing: [web] }).planned[0];
  assert.ok(items.errors.some((e) => e.field === "sku" && /use the order screen/.test(e.message)));
  const fee = preview(csv([{ operation: "UPDATE", platform: "Bikubuy", order_number: "BK-000187", platform_fee: "50" }]), { existing: [web] }).planned[0];
  assert.ok(fee.errors.some((e) => e.field === "platform_fee"));
  const details = preview(csv([{ operation: "UPDATE", platform: "Bikubuy", order_number: "BK-000187", customer_name: "New Name" }]), { existing: [web] }).planned[0];
  assert.equal(details.status, "VALID", JSON.stringify(details.errors));
});

test("UPDATE: two rows pointing at the same existing order are refused (an order appears once per file)", () => {
  const { planned } = preview(csv([
    { operation: "UPDATE", platform: "Daraz", platform_order_id: "DRZ-100199", customer_name: "A B" },
    { operation: "UPDATE", platform: "Daraz", order_number: "BK-000321", customer_name: "C D" },
  ]), { existing: [existingThirdParty()] });
  assert.equal(planned.filter((p) => p.status === "INVALID").length, 1);
  assert.ok(planned.some((p) => p.errors.some((e) => /same order as the one on row/.test(e.message))));
});

// ---------------------------------------------------------------------------------------------- DELETE
test("DELETE a cancelled website order is valid; reason is carried", () => {
  const { planned } = preview(csv([{ operation: "DELETE", platform: "Bikubuy", order_number: "BK-000187", delete_reason: "Duplicate test order" }]), { existing: [existingWebsite()] });
  assert.equal(planned[0].status, "VALID", JSON.stringify(planned[0].errors));
  assert.equal(planned[0].order.deleteReason, "Duplicate test order");
});

test("DELETE refuses: not cancelled, third-party, already deleted, unknown, no permission - each with its own reason", () => {
  const run = (row, existing, perms) => preview(csv([row]), { existing, perms }).planned[0];
  const pending = run({ operation: "DELETE", platform: "Bikubuy", order_number: "BK-000187" }, [existingWebsite({ status: "PENDING" })]);
  assert.match(pending.errors[0].message, /Only cancelled orders can be deleted/);
  const tp = run({ operation: "DELETE", platform: "Daraz", platform_order_id: "DRZ-100199" }, [existingThirdParty()]);
  assert.match(tp.errors[0].message, /Imported orders cannot be deleted/);
  const del = run({ operation: "DELETE", platform: "Bikubuy", order_number: "BK-000187" }, [existingWebsite({ deletedAt: new Date() })]);
  assert.match(del.errors[0].message, /was deleted and cannot be changed/);
  const none = run({ operation: "DELETE", platform: "Bikubuy", order_number: "BK-999999" }, []);
  assert.match(none.errors[0].message, /No order found/);
  const noPerm = run({ operation: "DELETE", platform: "Bikubuy", order_number: "BK-000187" }, [existingWebsite()], ["orders.import"]);
  assert.match(noPerm.errors[0].message, /orders\.delete/);
});

// ---------------------------------------------------------------------------------------------- accounting for rows
test("a mixed file: every row is accounted for in exactly one planned order, valid or not", () => {
  const text = csv([
    ...buildSampleRows(pickSampleVariations(CATALOGUE), STAMP),
    { operation: "UPDATE", platform: "Daraz", platform_order_id: "DRZ-100199", customer_name: "New Name" },
    { operation: "DELETE", platform: "Bikubuy", order_number: "BK-000187" },
    { operation: "CREATE", platform: "Daraz", platform_order_id: "BAD", sku: "NOPE" },
  ]);
  const { parsed, planned } = preview(text, { existing: [existingThirdParty(), existingWebsite()] });
  const rows = planned.flatMap((p) => p.order.rows).sort((a, b) => a - b);
  assert.deepEqual(rows, parsed.rows.map((r) => r.rowNumber));
  assert.equal(planned.filter((p) => p.status === "INVALID").length, 1);
  assert.equal(planned.filter((p) => p.status === "VALID").length, planned.length - 1);
});

// ---------------------------------------------------------------------------------------------- MINI PHASE 00D-A (D2)
// The downloadable sample used Math.floor on PAISA, so a 10% discount on 2415 taka became "241.50" (a fractional-taka discount).
// The calculated discount is a money amount and must be a WHOLE taka (00B rule: Math.round once), with the total kept consistent.
test("[D2] sample CSV discount is a whole taka (was 241.50) and the order total stays consistent", () => {
  const fractionalProne = [
    { id: "d1", sku: "A-1", price: 1205, salePrice: null, productId: "pd1", product: { id: "pd1", name: "A" } },
    { id: "d2", sku: "B-2", price: 5, salePrice: null, productId: "pd2", product: { id: "pd2", name: "B" } },
    { id: "d3", sku: "C-3", price: 333, salePrice: null, productId: "pd3", product: { id: "pd3", name: "C" } },
  ];
  const picked = pickSampleVariations(fractionalProne);
  const rows = buildSampleRows(picked, STAMP);
  const first = rows.find((r) => r.discount !== undefined && r.platform_order_id.startsWith("DRZ-") && r.platform_order_id.endsWith("-001"));
  // 2 x A-1 (1205) + 1 x B-2 (5) = 2415; 10% = 241.5 -> Math.round -> 242 (never 241.50)
  assert.equal(first.discount, "242");
  assert.equal(first.order_total, String(2415 - 242 + 60 + 20));
  for (const r of rows) {
    if (r.discount === undefined) continue;
    assert.match(r.discount, /^\d+$/, `discount "${r.discount}" must be a whole taka`);
  }
  // the generated sample still passes the real importer validation, and the CSV text has no fractional discount
  const text = sampleCsv(picked, STAMP);
  const { planned } = preview(text, { variations: fractionalProne });
  assert.deepEqual(problems(planned), []);
  assert.doesNotMatch(text, /241\.50/);
});

test("[D2] sample CSV discount is whole for the standard test catalogue too (incl. a legacy 199.50 unit price)", () => {
  const rows = buildSampleRows(pickSampleVariations(CATALOGUE), STAMP);
  for (const r of rows) if (r.discount !== undefined) assert.match(r.discount, /^\d+$/, r.platform_order_id);
});
