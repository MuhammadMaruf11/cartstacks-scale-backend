// Run with: npm run test:orders-pdf-export
// 12CD - All Orders PDF export: selection (ids / filters / pagination), permissions, columns, totals, layouts on a recording canvas
// (repeated headers, no clipped text, no blank pages, long text, large datasets) and source-level wiring checks.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RecordingCanvas } from "../../print/pdf/canvas.recording.ts";
import { pageSize, LAYOUTS, columnsForLayout, resolveColumns, fitColumns, ALL_COLUMNS, usableWidth } from "./order-pdf-export.columns.ts";
import {
  PdfExportGuard, buildOptions, checkPdfExport, computeTotals, formatMoney, groupItems, flattenItems, normalizeSelection, runPdfExport, toMinor, columnTotal, describeSelection, exportFilename,
} from "./order-pdf-export.core.ts";
import { renderReport } from "./order-pdf-export.layout.ts";
import { parseOrderListFilter } from "../order-list-filter.util.ts";
import { PERMISSION_CATALOG, DEFAULT_ROLE_PERMISSIONS } from "../../rbac/permission-catalog.ts";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const measure = (t, size, bold) => Array.from(t).length * size * (bold ? 0.55 : 0.5);

// ---------------------------------------------------------------- fixtures
function makeOrder(i, over = {}) {
  const n = String(i).padStart(5, "0");
  const items = over.items ?? [
    { productName: `Product ${i % 7}`, sku: `SKU-${i % 7}`, variation: i % 2 ? "Black / M" : null, quantity: 1 + (i % 3), unitPriceMinor: 150000, lineTotalMinor: 150000 * (1 + (i % 3)), costMinor: 90000 },
    { productName: `Gift wrap`, sku: "GW-1", variation: null, quantity: 1, unitPriceMinor: 5000, lineTotalMinor: 5000, costMinor: null },
  ];
  const subtotal = items.reduce((s, x) => s + x.lineTotalMinor, 0);
  return {
    id: `o${i}`, orderNumber: `BK-${n}`, createdAt: new Date(Date.UTC(2026, 10, 1 + (i % 25), 6, 30)),
    platform: i % 3 === 0 ? "Daraz" : "Bikubuy", platformOrderId: i % 3 === 0 ? `DZ-${n}` : `BK-${n}`,
    status: i % 10 === 0 ? "CANCELLED" : "CONFIRMED", paymentStatus: i % 4 === 0 ? "PAID" : "UNPAID", paymentMethod: "Cash on delivery",
    customerName: `Customer ${i}`, customerPhone: `0171${n}`, customerEmail: `c${i}@example.com`, address: `House ${i}, Road 5, Dhanmondi, Dhaka`,
    deliveryZone: "Inside Dhaka", courier: null, trackingNumber: null,
    subtotalMinor: subtotal, discountMinor: 1000, deliveryChargeMinor: 6000, platformFeeMinor: 2000, totalMinor: subtotal - 1000 + 6000 + 2000,
    createdBy: "Rafi", creationChannel: "ADMIN_MANUAL", originLocation: "Dhaka, BD", sourceUrl: "https://example.com/x",
    items, deletedAt: null, offloadedAt: null, ...over,
  };
}

function makeStore(count, extra = []) {
  const all = [...Array.from({ length: count }, (_, i) => makeOrder(i + 1)), ...extra];
  const calls = { findIdsByFilter: [], sortIds: [], loadOrders: [], audit: [], rendered: [] };
  const perms = new Set(["orders.view", "orders.export"]);
  const deps = {
    hasPermission: async (k) => perms.has(k),
    // the filter resolver: ONE un-paged result (the page the user looks at never reaches it)
    findIdsByFilter: async (filter, sort, cap) => {
      calls.findIdsByFilter.push({ filter, sort, cap });
      let rows = all.filter((o) => !o.deletedAt && !o.offloadedAt);
      if (filter.status) rows = rows.filter((o) => o.status === filter.status);
      if (filter.platform) rows = rows.filter((o) => o.platform === filter.platform);
      if (filter.search) rows = rows.filter((o) => o.customerName.includes(filter.search));
      if (rows.length > cap) throw new (await import("./order-pdf-export.errors.ts")).PdfExportError(400, "TOO_MANY", `${rows.length} orders match`);
      return { ids: rows.map((o) => o.id), total: rows.length };
    },
    sortIds: async (ids, sort) => { calls.sortIds.push({ ids, sort }); return all.filter((o) => ids.includes(o.id)).map((o) => o.id); },
    loadOrders: async (ids, need) => { calls.loadOrders.push({ ids, need }); return all.filter((o) => ids.includes(o.id)); },
    render: async (model) => {
      const size = pageSize(model.paper, model.orientation);
      const c = new RecordingCanvas(size, measure);
      const r = await renderReport(c, model);
      calls.rendered.push({ model, canvas: c, pages: r.pages });
      return Buffer.from("%PDF-1.4 fake");
    },
    audit: async (e) => { calls.audit.push(e); },
    actorName: async () => "Rafi Admin",
    now: () => new Date("2026-11-27T08:00:00Z"),
  };
  return { all, deps, calls, perms, ctx: { actorId: "u1", guard: new PdfExportGuard(3) } };
}

// ---------------------------------------------------------------- selected export
test("selected export: exports exactly the chosen orders, in the list's order, and reports counts", async () => {
  const s = makeStore(60);
  const ids = ["o41", "o3", "o17", "o3"]; // picked on different pages, one picked twice
  const r = await runPdfExport({ ids, layout: "COMPACT" }, s.ctx, s.deps);
  assert.equal(r.summary.mode, "ids");
  assert.equal(r.summary.requested, 3);
  assert.equal(r.summary.included, 3);
  assert.equal(r.summary.duplicatesIgnored, 1);
  assert.deepEqual(s.calls.rendered[0].model.orders.map((o) => o.id).sort(), ["o17", "o3", "o41"]);
  assert.equal(r.contentType, "application/pdf");
  assert.equal(r.inline, false);
  assert.match(r.filename, /^orders-compact-20261127-1400\.pdf$/); // Dhaka time
  assert.equal(s.calls.findIdsByFilter.length, 0, "ids mode never runs the filter query");
});

test("selected export: deleted / offloaded / missing orders are listed, never silently skipped, and need acknowledgement", async () => {
  const s = makeStore(5, [makeOrder(90, { deletedAt: new Date() }), makeOrder(91, { offloadedAt: new Date() })]);
  const ids = ["o1", "o90", "o91", "ghost"];
  const chk = await checkPdfExport({ ids, layout: "COMPACT" }, s.ctx, s.deps);
  assert.equal(chk.requested, 4);
  assert.equal(chk.exportable, 1);
  assert.deepEqual(chk.problems.map((p) => p.code).sort(), ["NOT_FOUND", "ORDER_DELETED", "ORDER_OFFLOADED"]);
  assert.equal(chk.requested, chk.exportable + chk.skipped);
  await assert.rejects(runPdfExport({ ids, layout: "COMPACT" }, s.ctx, s.deps), (e) => e.status === 409 && e.code === "PROBLEMS_UNACKNOWLEDGED" && e.details.problems.length === 3);
  const ok = await runPdfExport({ ids, layout: "COMPACT", acknowledgeSkipped: true }, s.ctx, s.deps);
  assert.equal(ok.summary.included, 1);
  assert.equal(ok.summary.skipped, 3);
  await assert.rejects(runPdfExport({ ids: ["o90"], layout: "COMPACT", acknowledgeSkipped: true }, s.ctx, s.deps), (e) => e.code === "NOTHING_TO_EXPORT");
});

test("selection: exactly one of ids / filter, no empty selection, bounded", () => {
  assert.throws(() => normalizeSelection({ layout: "COMPACT" }), (e) => e.code === "BAD_SELECTION");
  assert.throws(() => normalizeSelection({ layout: "COMPACT", ids: ["a"], filter: {} }), (e) => e.code === "BAD_SELECTION");
  assert.throws(() => normalizeSelection({ layout: "COMPACT", ids: [] }), (e) => e.code === "EMPTY_SELECTION");
  assert.throws(() => normalizeSelection({ layout: "COMPACT", ids: Array.from({ length: 5001 }, (_, i) => `x${i}`) }), (e) => e.code === "TOO_MANY");
});

// ---------------------------------------------------------------- filtered export + pagination
test("filtered export: exports the ENTIRE matching dataset, not the visible page; page / limit are not inputs", async () => {
  const s = makeStore(250);
  const PAGE = 20;
  const visiblePage = s.all.slice(0, PAGE); // what the list shows
  const matching = s.all.filter((o) => o.status === "CONFIRMED").length;
  const r = await runPdfExport({ filter: { status: "CONFIRMED" }, expectedTotal: matching, layout: "COMPACT", sortBy: "total", sortOrder: "asc" }, s.ctx, s.deps);
  assert.equal(r.summary.included, matching);
  assert.ok(matching > visiblePage.length);
  const rendered = s.calls.rendered[0].model.orders;
  assert.equal(new Set(rendered.map((o) => o.id)).size, matching, "no order repeated");
  assert.ok(rendered.every((o) => o.status === "CONFIRMED"));
  // the resolver got the filter + the list's sort and nothing about a page
  const call = s.calls.findIdsByFilter[0];
  assert.deepEqual(call.filter, { status: "CONFIRMED" });
  assert.deepEqual(call.sort, { sortBy: "total", sortOrder: "asc" });
  assert.ok(!("page" in call) && !("limit" in call.filter) && !("page" in call.filter));
});

test("filtered export: the same filters give the same set whichever page the user is on; changing a filter changes the set", async () => {
  const s = makeStore(120);
  const run = (filter) => runPdfExport({ filter, layout: "COMPACT" }, { ...s.ctx, guard: new PdfExportGuard(3) }, s.deps).then(() => s.calls.rendered.at(-1).model.orders.map((o) => o.id));
  const a = await run({ platform: "Daraz" });
  const b = await run({ platform: "Daraz" });
  assert.deepEqual(a, b);
  const c = await run({ platform: "Bikubuy" });
  assert.ok(c.length > 0 && !c.some((id) => a.includes(id)));
  assert.equal(a.length + c.length, s.all.length);
});

test("filtered export: a changed live count is refused (409) instead of exporting a surprise; the dry run reports it", async () => {
  const s = makeStore(30);
  await assert.rejects(runPdfExport({ filter: {}, expectedTotal: 25, layout: "COMPACT" }, s.ctx, s.deps), (e) => e.status === 409 && e.code === "SELECTION_CHANGED" && e.details.expected === 25 && e.details.actual === 30);
  const chk = await checkPdfExport({ filter: {}, expectedTotal: 25, layout: "COMPACT" }, s.ctx, s.deps);
  assert.equal(chk.selectionChanged, true);
  assert.equal(chk.matching, 30);
});

test("dry run of a filter selection counts ids only: it does not load thousands of orders", async () => {
  const s = makeStore(300);
  const chk = await checkPdfExport({ filter: { status: "CONFIRMED" }, layout: "DETAILED" }, s.ctx, s.deps);
  assert.equal(chk.exportable, chk.matching);
  assert.equal(chk.skipped, 0);
  assert.equal(s.calls.loadOrders.length, 0);
  const byIds = await checkPdfExport({ ids: ["o1", "o2"], layout: "COMPACT" }, s.ctx, s.deps);
  assert.equal(byIds.exportable, 2);
  assert.equal(s.calls.loadOrders.length, 1);
});

test("filtered export: over the layout's cap is refused, never truncated", async () => {
  const s = makeStore(1501);
  await assert.rejects(runPdfExport({ filter: {}, layout: "DETAILED" }, s.ctx, s.deps), (e) => e.code === "TOO_MANY");
  const ok = await runPdfExport({ filter: {}, layout: "COMPACT" }, s.ctx, s.deps);
  assert.equal(ok.summary.included, 1501);
});

test("filter parsing: same fields and validation as GET /orders; unknown keys are ignored, never widened", () => {
  const p = parseOrderListFilter({ status: "PENDING", search: "  rafi ", source: "bogus", page: 4, limit: 20, evil: "1" });
  assert.deepEqual({ status: p.status, search: p.search, source: p.source }, { status: "PENDING", search: "rafi", source: undefined });
  assert.ok(!("page" in p) && !("evil" in p));
  assert.throws(() => parseOrderListFilter({ status: "NOPE" }), /Invalid status/);
  assert.throws(() => parseOrderListFilter({ paymentStatus: "NOPE" }), /Invalid paymentStatus/);
});

// ---------------------------------------------------------------- totals
test("totals: integer arithmetic, exact to the paisa, and status breakdown", () => {
  assert.equal(toMinor("0.1") + toMinor("0.2"), 30);
  assert.equal(toMinor({ toString: () => "1234.56" }), 123456);
  assert.equal(formatMoney(123456789), "1,234,567.89");
  assert.equal(formatMoney(-5), "-0.05");
  const orders = Array.from({ length: 1000 }, (_, i) => makeOrder(i + 1, { items: [{ productName: "P", sku: "S", variation: null, quantity: 2, unitPriceMinor: 3333, lineTotalMinor: 6666, costMinor: 1000 }], subtotalMinor: 6666, discountMinor: 0, deliveryChargeMinor: 1, platformFeeMinor: 0, totalMinor: 6667 }));
  const t = computeTotals(orders);
  assert.equal(t.orderCount, 1000);
  assert.equal(t.lineCount, 1000);
  assert.equal(t.unitCount, 2000);
  assert.equal(t.totalMinor, 6_667_000);
  assert.equal(t.subtotalMinor, 6_666_000);
  assert.equal(t.deliveryChargeMinor, 1000);
  assert.equal(t.marginMinor, 1000 * (6666 - 2000));
  assert.equal(t.activeCount, 900);
  assert.equal(t.activeTotalMinor, 900 * 6667);
  assert.equal(t.byStatus.reduce((s, x) => s + x.count, 0), 1000);
  const col = (k) => ALL_COLUMNS.find((c) => c.key === k);
  assert.equal(columnTotal(col("total"), orders), formatMoney(6_667_000));
  assert.equal(columnTotal(col("quantity"), orders), "2000");
  assert.equal(columnTotal(col("customerName"), orders), null);
});

test("totals: item margin counts only lines with a recorded cost and says how many it left out", () => {
  const t = computeTotals([makeOrder(1)]);
  assert.equal(t.itemsWithoutCost, 1);
  assert.equal(t.lineCount, 2);
});

test("totals row and summary appear on the last page and match the data (large dataset)", async () => {
  const s = makeStore(800);
  await runPdfExport({ filter: {}, layout: "COMPACT" }, s.ctx, s.deps);
  const { canvas, model } = s.calls.rendered[0];
  const text = canvas.allText();
  assert.ok(text.includes(formatMoney(model.totals.totalMinor)), "grand total printed");
  assert.ok(text.some((x) => x.startsWith("Total (800 orders)")));
  assert.ok(text.includes("Report totals"));
});

// ---------------------------------------------------------------- permissions + columns
test("permissions: needs orders.view AND orders.export; refused before anything is loaded", async () => {
  const s = makeStore(3);
  s.perms.delete("orders.export");
  await assert.rejects(runPdfExport({ ids: ["o1"], layout: "COMPACT" }, s.ctx, s.deps), (e) => e.status === 403 && e.details.missing.includes("orders.export"));
  s.perms.add("orders.export"); s.perms.delete("orders.view");
  await assert.rejects(checkPdfExport({ ids: ["o1"], layout: "COMPACT" }, s.ctx, s.deps), (e) => e.status === 403);
  assert.equal(s.calls.loadOrders.length, 0);
  await assert.rejects(runPdfExport({ ids: ["o1"], layout: "COMPACT" }, { ...s.ctx, actorId: null }, s.deps), (e) => e.status === 403);
});

test("internal fields: refused without orders.export_internal, never part of a default, and not even loaded", async () => {
  const s = makeStore(3);
  for (const layout of Object.keys(LAYOUTS)) assert.ok(!LAYOUTS[layout].defaultColumns.some((k) => ALL_COLUMNS.find((c) => c.key === k).internal), `${layout} default has no internal column`);
  await assert.rejects(
    runPdfExport({ ids: ["o1"], layout: "COMPACT", columns: ["orderNumber", "createdBy", "sourceUrl"] }, s.ctx, s.deps),
    (e) => e.status === 403 && e.code === "COLUMN_FORBIDDEN" && e.details.columns.join() === "createdBy,sourceUrl",
  );
  await assert.rejects(runPdfExport({ ids: ["o1"], layout: "ITEM_WISE", columns: ["itemProduct", "itemCostPrice"] }, s.ctx, s.deps), (e) => e.code === "COLUMN_FORBIDDEN");
  assert.equal(s.calls.loadOrders.length, 0, "refused before loading");
  // the loader is told whether internal data may be read
  await runPdfExport({ ids: ["o1"], layout: "COMPACT" }, s.ctx, s.deps);
  assert.equal(s.calls.loadOrders[0].need.internal, false);
  s.perms.add("orders.export_internal");
  const r = await runPdfExport({ ids: ["o1"], layout: "COMPACT", columns: ["orderNumber", "createdBy"] }, { ...s.ctx, guard: new PdfExportGuard(3) }, s.deps);
  assert.equal(s.calls.loadOrders.at(-1).need.internal, true);
  const m = s.calls.rendered.at(-1);
  assert.equal(m.model.containsInternal, true);
  assert.ok(m.canvas.allText().some((t) => /CONTAINS INTERNAL DATA/.test(t)), "every page footer warns");
  assert.deepEqual(s.calls.audit.at(-1).after.internalColumns, ["createdBy"]);
  assert.equal(r.summary.included, 1);
});

test("options: internal columns are not even listed for a caller without the right", () => {
  const without = buildOptions({ internal: false });
  const withIt = buildOptions({ internal: true });
  for (const l of without.layouts) assert.ok(l.columns.every((c) => !c.internal), l.id);
  assert.ok(withIt.layouts.some((l) => l.columns.some((c) => c.internal)));
  assert.equal(without.canExportInternal, false);
  assert.deepEqual(without.layouts.map((l) => l.id), ["COMPACT", "DETAILED", "ITEM_WISE", "CUSTOMER_DELIVERY"]);
});

test("permissions catalogue: new keys exist; Staff gets neither, Admin only orders.export", () => {
  const keys = PERMISSION_CATALOG.map((p) => p.key);
  assert.ok(keys.includes("orders.export") && keys.includes("orders.export_internal"));
  assert.ok(!DEFAULT_ROLE_PERMISSIONS.staff.includes("orders.export"));
  assert.ok(!DEFAULT_ROLE_PERMISSIONS.staff.includes("orders.export_internal"));
  assert.ok(DEFAULT_ROLE_PERMISSIONS.admin.includes("orders.export"));
  assert.ok(!DEFAULT_ROLE_PERMISSIONS.admin.includes("orders.export_internal"));
});

test("columns: every required field is available, layouts accept only their own columns, unknown ones are refused", () => {
  const compact = new Set(columnsForLayout("COMPACT").map((c) => c.key));
  for (const k of ["orderNumber", "platform", "platformOrderId", "date", "customerName", "customerPhone", "address", "products", "skus", "variations", "quantity", "subtotal", "discount", "deliveryCharge", "platformFee", "total", "paymentMethod", "paymentStatus", "status"]) assert.ok(compact.has(k), k);
  const item = new Set(columnsForLayout("ITEM_WISE").map((c) => c.key));
  for (const k of ["itemProduct", "itemSku", "itemVariation", "itemQuantity"]) assert.ok(item.has(k), k);
  assert.ok(!item.has("total") && !item.has("subtotal"), "order-level amounts would double count in the item report");
  assert.throws(() => resolveColumns("COMPACT", ["nope"], { internal: false }), (e) => e.code === "BAD_COLUMN");
  assert.throws(() => resolveColumns("COMPACT", ["itemSku"], { internal: false }), (e) => e.code === "COLUMN_NOT_IN_LAYOUT");
  assert.throws(() => resolveColumns("ITEM_WISE", ["orderNumber"], { internal: false }), (e) => e.code === "NO_ITEM_COLUMNS");
  const d = resolveColumns("DETAILED", ["customerName", "itemProduct"], { internal: false });
  assert.equal(d.columns[0].key, "orderNumber", "the detailed report always carries the order number");
  assert.deepEqual(d.added, ["orderNumber"]);
  assert.deepEqual(resolveColumns("COMPACT", [], { internal: false }).columns.map((c) => c.key), LAYOUTS.COMPACT.defaultColumns);
  assert.deepEqual(resolveColumns("COMPACT", ["total", "orderNumber", "total"], { internal: false }).columns.map((c) => c.key), ["total", "orderNumber"], "caller's order kept, duplicates dropped");
});

test("columns: widths fill the page exactly, and columns that cannot fit are refused, not squeezed", () => {
  for (const layout of Object.keys(LAYOUTS)) {
    for (const orientation of ["portrait", "landscape"]) {
      const cols = resolveColumns(layout, undefined, { internal: false }).columns.filter((c) => (layout === "DETAILED" ? c.scope === "item" : true));
      const avail = usableWidth("A4", orientation);
      const need = cols.reduce((s, c) => s + c.minWidth, 0);
      if (need <= avail) {
        const w = fitColumns(cols, avail);
        assert.ok(Math.abs(w.reduce((a, b) => a + b, 0) - avail) < 0.01);
        w.forEach((x, i) => assert.ok(x >= cols[i].minWidth - 0.001));
      }
    }
  }
  const everything = columnsForLayout("COMPACT").filter((c) => !c.internal);
  assert.throws(() => fitColumns(everything, usableWidth("A4", "portrait")), (e) => e.code === "TOO_WIDE");
});

test("guard: a double click is refused while the first export runs; the slot is freed afterwards even on failure", async () => {
  const s = makeStore(3);
  let release;
  const slow = { ...s.deps, render: () => new Promise((r) => { release = () => r(Buffer.from("%PDF-1.4")); }) };
  const first = runPdfExport({ ids: ["o1"], layout: "COMPACT" }, s.ctx, slow);
  await new Promise((r) => setImmediate(r));
  await assert.rejects(runPdfExport({ ids: ["o1"], layout: "COMPACT" }, s.ctx, slow), (e) => e.status === 409 && e.code === "EXPORT_IN_PROGRESS");
  release();
  await first;
  assert.equal(s.ctx.guard.active, 0);
  await assert.rejects(runPdfExport({ ids: ["o1"], layout: "COMPACT" }, s.ctx, { ...s.deps, render: async () => Buffer.from("nope") }), (e) => e.code === "RENDER_FAILED");
  assert.equal(s.ctx.guard.active, 0);
  const g = new PdfExportGuard(1);
  g.acquire("a");
  assert.throws(() => g.acquire("b"), (e) => e.status === 429);
});

test("preview: first orders only, labelled, no totals, audited as a preview; download is audited with filter KEYS only", async () => {
  const s = makeStore(40);
  const r = await runPdfExport({ filter: { search: "0171999" }, layout: "COMPACT", ids: undefined }, s.ctx, s.deps).catch((e) => e);
  assert.ok(r.code === "NOTHING_TO_EXPORT" || r.summary, "empty filter result is a clear refusal");
  const p = await runPdfExport({ filter: {}, layout: "COMPACT" }, { ...s.ctx, guard: new PdfExportGuard(3) }, s.deps, { preview: true });
  assert.equal(p.summary.included, 10);
  assert.equal(p.inline, true);
  assert.match(p.filename, /^preview-/);
  const rec = s.calls.rendered.at(-1);
  assert.match(rec.model.previewNote, /first 10 of 40/);
  assert.ok(!rec.canvas.allText().includes("Report totals"));
  assert.equal(s.calls.audit.at(-1).action, "orders.pdf_export_preview");
  await runPdfExport({ filter: { search: "Customer 1" }, layout: "COMPACT" }, { ...s.ctx, guard: new PdfExportGuard(3) }, s.deps);
  const a = s.calls.audit.at(-1);
  assert.equal(a.action, "orders.pdf_export");
  assert.deepEqual(a.after.filterKeys, ["search"]);
  assert.ok(!JSON.stringify(a).includes("Customer 1"), "no search text in the audit row");
  const printed = await runPdfExport({ ids: ["o1"], layout: "COMPACT", intent: "PRINT" }, { ...s.ctx, guard: new PdfExportGuard(3) }, s.deps);
  assert.equal(printed.inline, true);
});

test("filter summary names the filters, the count and the sort", () => {
  const sel = normalizeSelection({ layout: "COMPACT", filter: { status: "READY_TO_SHIP", platform: "Daraz", dateFrom: "2026-11-01", dateTo: "2026-11-27" }, sortBy: "total", sortOrder: "desc" });
  const lines = describeSelection(sel, 42).join("\n");
  assert.match(lines, /Status: Ready to ship/);
  assert.match(lines, /Platform: Daraz/);
  assert.match(lines, /01 Nov 2026 to 27 Nov 2026/);
  assert.match(lines, /Matching orders: 42/);
  assert.match(lines, /Sorted by: Total \(highest first\)/);
  assert.match(describeSelection(normalizeSelection({ layout: "COMPACT", filter: {} }), 3).join("\n"), /none \(every order\)/);
  assert.equal(exportFilename("ITEM_WISE", new Date("2026-11-27T20:05:00Z")), "orders-item-wise-20261128-0205.pdf");
});

// ---------------------------------------------------------------- layouts on a recording canvas
async function draw(layout, orders, over = {}) {
  const orientation = over.orientation ?? LAYOUTS[layout].defaultOrientation;
  const paper = over.paper ?? "A4";
  const cols = resolveColumns(layout, over.columns, { internal: !!over.internal }).columns;
  const tableCols = layout === "DETAILED" ? cols.filter((c) => c.scope === "item") : cols;
  const model = {
    title: LAYOUTS[layout].label, layout, orientation, paper, columns: cols, widths: tableCols.length ? fitColumns(tableCols, usableWidth(paper, orientation)) : [],
    orders, totals: computeTotals(orders), filterLines: ["Filters: none (every order)", "Sorted by: Date (newest first)"], generatedAt: new Date("2026-11-27T08:00:00Z"),
    generatedBy: "Rafi Admin", groupItems: over.groupItems !== false, includeTotals: over.includeTotals !== false, containsInternal: !!over.internal, previewNote: null, matchingTotal: orders.length,
  };
  const c = new RecordingCanvas(pageSize(paper, orientation), measure);
  const { pages } = await renderReport(c, model);
  return { c, pages, model };
}
const headerLabelCount = (c, label, page) => c.textsOn(page).filter((t) => t.text === label && t.bold).length;

for (const layout of Object.keys(LAYOUTS)) {
  for (const orientation of ["portrait", "landscape"]) {
    test(`layout ${layout} ${orientation}: no clipped or off-page text, no blank page, page numbers on every page`, async () => {
      const orders = Array.from({ length: 120 }, (_, i) => makeOrder(i + 1));
      const defaults = LAYOUTS[layout].defaultColumns;
      const fits = (() => { try { resolveColumns(layout, defaults, { internal: false }); fitColumns(columnsForLayout(layout).filter((c) => defaults.includes(c.key) && (layout !== "DETAILED" || c.scope === "item")), usableWidth("A4", orientation)); return true; } catch { return false; } })();
      if (!fits) return; // refused by TOO_WIDE (tested above)
      const { c, pages } = await draw(layout, orders, { orientation });
      assert.deepEqual(c.violations, []);
      assert.deepEqual(c.blankPages(), []);
      assert.ok(pages > 1, "120 orders span several pages");
      for (let p = 0; p < pages; p++) assert.ok(c.textsOn(p).some((t) => t.text === `Page ${p + 1} of ${pages}`), `page ${p + 1} numbered`);
    });
  }
}

test("compact list: header row is repeated on every page and the title block only on the first", async () => {
  const orders = Array.from({ length: 300 }, (_, i) => makeOrder(i + 1));
  const { c, pages } = await draw("COMPACT", orders);
  assert.ok(pages >= 4);
  for (let p = 0; p < pages - 0; p++) {
    const text = c.textsOn(p).map((t) => t.text);
    if (p < pages - 1 || text.includes("Order no.")) assert.ok(text.includes("Order no.") || p === pages - 1, `page ${p + 1} has the table header`);
  }
  for (let p = 0; p < pages - 1; p++) assert.equal(headerLabelCount(c, "Order no.", p), 1, `header once on page ${p + 1}`);
  assert.ok(c.textsOn(0).some((t) => t.text === "Compact Order List" && t.size === 15));
  assert.ok(c.textsOn(1).some((t) => t.text === "(continued)"));
  assert.ok(!c.textsOn(1).some((t) => t.size === 15), "no second title block");
  // every order appears exactly once
  const nums = c.allText().filter((t) => /^BK-\d{5}$/.test(t));
  assert.equal(nums.length, 300);
  assert.equal(new Set(nums).size, 300);
});

test("large dataset: 5,000 orders render in bounded time without violations", async () => {
  const orders = Array.from({ length: 5000 }, (_, i) => makeOrder(i + 1));
  const t0 = Date.now();
  const { c, pages } = await draw("COMPACT", orders);
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0}ms`);
  assert.deepEqual(c.violations, []);
  assert.deepEqual(c.blankPages(), []);
  assert.ok(pages > 80);
  assert.equal(c.allText().filter((t) => /^BK-\d{5}$/.test(t)).length, 5000);
});

test("long text: a very long address and a long unbreakable SKU wrap inside their columns; a row taller than a page continues on the next", async () => {
  const addr = `Flat 7B, ${"Very Long Road Name ".repeat(60)}Dhaka`;
  const longSku = "SKU-" + "X".repeat(150);
  const o = makeOrder(1, { address: addr, items: [{ productName: "N".repeat(400), sku: longSku, variation: null, quantity: 1, unitPriceMinor: 100, lineTotalMinor: 100, costMinor: null }] });
  for (const layout of ["CUSTOMER_DELIVERY", "COMPACT", "ITEM_WISE", "DETAILED"]) {
    const columns = layout === "COMPACT" ? ["orderNumber", "address", "skus", "products", "total"] : undefined;
    const { c } = await draw(layout, [o, makeOrder(2)], { columns, orientation: "landscape" });
    assert.deepEqual(c.violations, [], layout);
    assert.deepEqual(c.blankPages(), [], layout);
  }
  // an address is bounded (1,500 characters, cut with a visible ellipsis); a product list is not, so it is the cell that can outgrow a page
  const cut = await draw("CUSTOMER_DELIVERY", [makeOrder(4, { address: "word ".repeat(9000) })]);
  assert.ok(cut.c.allText().some((t) => t.endsWith("…")), "a cut is visible, never silent");
  const huge = makeOrder(3, { items: Array.from({ length: 700 }, (_, i) => ({ productName: `Line ${i}`, sku: `S${i}`, variation: null, quantity: 1, unitPriceMinor: 100, lineTotalMinor: 100, costMinor: null })) });
  const { c, pages } = await draw("COMPACT", [huge], { columns: ["orderNumber", "products", "total"] });
  assert.deepEqual(c.violations, []);
  assert.deepEqual(c.blankPages(), []);
  assert.ok(pages >= 3, "the tall row continues over pages");
  assert.equal(c.allText().filter((t) => /^Line \d+ × 1$/.test(t)).length, 700, "every line of the cell is printed");
  assert.equal(headerLabelCount(c, "Order no.", 1), 1, "header repeated on the continuation page");
});

test("item-wise report: grouped by product with unit/amount subtotals that add up to the grand total", async () => {
  const orders = Array.from({ length: 40 }, (_, i) => makeOrder(i + 1));
  const groups = groupItems(flattenItems(orders));
  assert.equal(groups.reduce((s, g) => s + g.units, 0), computeTotals(orders).unitCount);
  assert.equal(groups.reduce((s, g) => s + g.lineTotalMinor, 0), orders.reduce((s, o) => s + o.items.reduce((a, i) => a + i.lineTotalMinor, 0), 0));
  const { c } = await draw("ITEM_WISE", orders);
  const text = c.allText();
  assert.equal(text.filter((t) => t === "Product total").length, groups.length);
  assert.ok(text.some((t) => /^Total \(80 item lines\)/.test(t)));
  assert.deepEqual(c.violations, []);
  const flat = await draw("ITEM_WISE", orders, { groupItems: false });
  assert.equal(flat.c.allText().filter((t) => t === "Product total").length, 0);
});

test("item-wise report: a group title is never left alone at the bottom of a page", async () => {
  const orders = Array.from({ length: 200 }, (_, i) => makeOrder(i + 1));
  const { c, pages } = await draw("ITEM_WISE", orders);
  for (let p = 0; p < pages; p++) {
    const tx = c.textsOn(p).filter((t) => t.bold && /—\s+\d+ orders?, \d+ units?/.test(t.text));
    for (const g of tx) {
      const below = c.textsOn(p).filter((t) => t.y > g.y + 1 && t.y < c.pages[p].height - 40 && !t.bold);
      assert.ok(below.length > 0, `group "${g.text.slice(0, 30)}" on page ${p + 1} has rows under it`);
    }
  }
});

test("detailed report: one block per order with item lines and the amounts; blocks are kept together when they fit", async () => {
  const orders = Array.from({ length: 60 }, (_, i) => makeOrder(i + 1));
  const { c, pages } = await draw("DETAILED", orders);
  assert.deepEqual(c.violations, []);
  const text = c.allText();
  for (const label of ["Subtotal", "Discount", "Delivery", "Platform fee", "Total"]) assert.ok(text.filter((t) => t === label).length >= 60, label);
  const first = orders[0];
  assert.ok(text.some((t) => t.startsWith(first.orderNumber)));
  // a block never starts on one page and loses its band: every band has its amounts on the same page
  for (let p = 0; p < pages; p++) {
    const bands = c.textsOn(p).filter((t) => t.size === 9 && t.bold && t.text !== "Report totals").length;
    const totals = c.textsOn(p).filter((t) => t.text === "Total" && t.bold).length;
    assert.equal(bands, totals, `page ${p + 1}: ${bands} order bands, ${totals} totals`);
  }
  // an order with a very long item list still draws every line and repeats the item header on the next page
  const many = makeOrder(500, { items: Array.from({ length: 140 }, (_, i) => ({ productName: `Item ${i}`, sku: `S${i}`, variation: null, quantity: 1, unitPriceMinor: 100, lineTotalMinor: 100, costMinor: null })) });
  const big = await draw("DETAILED", [many]);
  assert.deepEqual(big.c.violations, []);
  assert.equal(big.c.allText().filter((t) => /^Item \d+$/.test(t)).length, 140);
  assert.ok(big.pages >= 3);
  for (let p = 1; p < big.pages; p++) if (big.c.textsOn(p).some((t) => /^Item \d+$/.test(t))) assert.equal(headerLabelCount(big.c, "Product", p), 1, `item header on page ${p + 1}`);
});

test("paper and orientation: page size follows the choice; A3 / Letter / Legal all render clean", async () => {
  assert.deepEqual(pageSize("A4", "landscape"), { width: 841.89, height: 595.28 });
  for (const paper of ["A3", "LETTER", "LEGAL"]) {
    const { c } = await draw("COMPACT", Array.from({ length: 50 }, (_, i) => makeOrder(i + 1)), { paper, orientation: "landscape" });
    assert.deepEqual(c.violations, [], paper);
    assert.equal(c.pages[0].width, pageSize(paper, "landscape").width);
  }
});

test("empty cells, zero-item orders and missing optional fields never break a layout", async () => {
  const bare = makeOrder(1, { items: [], customerEmail: null, courier: null, deliveryZone: null, platformOrderId: null, paymentMethod: null, address: "" });
  for (const layout of Object.keys(LAYOUTS)) {
    const { c } = await draw(layout, [bare], { columns: layout === "ITEM_WISE" ? ["orderNumber", "itemProduct", "itemQuantity"] : undefined });
    assert.deepEqual(c.violations, [], layout);
  }
  const itemless = await draw("ITEM_WISE", [bare], { columns: ["orderNumber", "itemProduct", "itemQuantity"] });
  assert.ok(itemless.c.allText().includes("The selected orders have no item lines."));
});

// ---------------------------------------------------------------- source wiring
const orders = read("../orders.service.ts");
const svc = read("./order-pdf-export.service.ts");
const ctl = read("./order-pdf-export.controller.ts");
const pdfkit = read("./order-pdf-export.pdfkit.ts");
const core = read("./order-pdf-export.core.ts");

test("wiring: the export resolves orders through the SAME buildListWhere / buildListOrderBy as the list - no second query implementation", () => {
  assert.equal((orders.match(/this\.buildListWhere\(params\)/g) || []).length, 2, "findAll + findIdsForExport only");
  assert.equal((orders.match(/this\.buildListOrderBy\(/g) || []).length >= 3, true, "findAll, findIdsForExport, sortIdsForExport");
  assert.match(svc, /this\.orders\.findIdsForExport\(/);
  assert.match(svc, /this\.orders\.sortIdsForExport\(/);
  assert.ok(!/order\.findMany\(\{\s*where:\s*\{\s*(deletedAt|status|customerName|OR)/.test(svc), "no hand-written list where in the export service");
  assert.ok(!/\bskip:|\btake:|\bpage\b/.test(svc.replace(/\/\/.*$/gm, "")), "the export service never pages");
  const sortBody = orders.slice(orders.indexOf("async sortIdsForExport("), orders.indexOf("async findByCustomer("));
  assert.ok(!/skip:|take:/.test(sortBody));
});

test("wiring: separate from invoices - nothing is issued, no print log, no invoice service", () => {
  assert.ok(!/invoice/i.test(svc.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")), "service does not touch invoices");
  assert.ok(!/orderPrintLog|issueForOrder|InvoicesService/.test(svc + core + ctl));
});

test("wiring: every route is role + permission gated, the service re-checks, and the PDF carries no token in a URL", () => {
  assert.equal((ctl.match(/@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN, Role\.STAFF\)/g) || []).length, 4);
  assert.equal((ctl.match(/@RequirePermissions\('orders\.export'\)/g) || []).length, 4);
  assert.match(ctl, /@Controller\('orders-pdf-export'\)/);
  assert.equal((ctl.match(/@(Get|Post)\(/g) || []).length, 4);
  assert.match(core, /hasPermission\('orders\.view'\)/);
  assert.match(core, /hasPermission\('orders\.export_internal'\)/);
  assert.match(ctl, /'Cache-Control': 'no-store'/);
  assert.match(ctl, /nosniff/);
});

test("wiring: internal data is selected from the database only for a permitted caller who chose an internal column", () => {
  assert.match(svc, /need\.internal && has\('createdBy'/);
  assert.match(svc, /need\.internal && has\('itemCostPrice'/);
  const loader = svc.slice(svc.indexOf("private async loadOrders"), svc.indexOf("private toPdfOrder"));
  for (const field of ["purchasePriceSnapshot", "originCity", "sourceUrl", "createdBy"]) {
    const at = loader.indexOf(field);
    assert.ok(at > -1, field);
    const before = loader.slice(Math.max(0, at - 400), at);
    assert.ok(/internalItem|internalOrder/.test(before), `${field} is behind the internal gate`);
  }
  assert.ok(!/rawResponse|txnId|passwordHash|originIpMasked/.test(svc), "payment internals / IP are never read");
});

test("wiring: renderer uses the shared canvas, fonts and a buffered document for page numbers", () => {
  assert.match(pdfkit, /bufferPages: true/);
  assert.match(pdfkit, /PdfKitCanvas/);
  assert.match(pdfkit, /registerPrintFonts/);
});

test("wiring: module registered, permissions migration is additive and idempotent", () => {
  assert.match(read("../../../app.module.ts"), /OrderPdfExportModule/);
  const sql = read("../../../../prisma/migrations/20270117010000_order_pdf_export_permissions/migration.sql");
  assert.ok(!/\b(DROP|DELETE|TRUNCATE|ALTER)\b/i.test(sql.replace(/--.*$/gm, "")));
  assert.equal((sql.match(/ON CONFLICT/g) || []).length, 2);
  assert.match(sql, /'orders\.export'/);
  assert.match(sql, /'orders\.export_internal'/);
});
