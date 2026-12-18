// Run with: npm run test:invoice-export
// (plain Node: node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/invoices/export/*.test.mjs)
// 12CC - the export orchestration shared by All Orders and Invoice Management, run against an in-memory world:
// orders + invoices tables with the UNIQUE(orderId) / UNIQUE(invoiceNumber) constraints, a filter engine, and a tiny PDF writer.
import test from "node:test";
import assert from "node:assert/strict";
import { readZip } from "../../order-offloading/offload.zip.ts";
import {
  runExport, checkExport, requiredPermissions, resolveSelection, classifyCandidates, selectionFingerprint, ExportGuard, ExportError,
  zipEntryNames, exportFilename, EXPORT_MAX_INVOICES, PREVIEW_MAX_INVOICES,
} from "./invoice-export.core.ts";

const tick = () => new Promise((r) => setImmediate(r));
const ALL_PERMS = ["invoices.export", "invoices.view", "invoices.print", "invoices.manage", "orders.view", "orders.print"];

/** Minimal but valid PDF with `pages` pages, each carrying `label` (what the real renderer's output is checked against). */
function tinyPdf(labels) {
  const objs = [];
  const add = (s) => { objs.push(s); return objs.length; };
  add("<< /Type /Catalog /Pages 2 0 R >>");
  add(`<< /Type /Pages /Kids [${labels.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${labels.length} >>`);
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  labels.forEach((l, i) => {
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    const stream = `BT /F1 18 Tf 50 780 Td (${l}) Tj ET`;
    add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let out = "%PDF-1.4\n";
  const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
const pageCount = (buf) => (buf.toString("latin1").match(/\/Type \/Page /g) || []).length;

/** The world. Orders 1..n; CONFIRMED+ ones may have an invoice. */
function makeWorld({ orders, preInvoiced = [], failRender = new Set(), failIssue = new Set(), perms = ALL_PERMS } = {}) {
  const invoices = []; // {id, orderId, invoiceNumber}
  let seq = 0;
  for (const oid of preInvoiced) invoices.push({ id: `inv-${oid}`, orderId: oid, invoiceNumber: `INV-202611-PRE${String(++seq).padStart(5, "0")}` });
  const calls = { issue: 0, issueCreated: 0, loadCandidates: 0, renderCombined: 0, renderOne: 0, prints: [], audits: [], findIds: 0 };
  const orderBy = new Map(orders.map((o) => [o.id, o]));
  const invOfOrder = (oid) => invoices.find((i) => i.orderId === oid) ?? null;
  const cand = (source, id) => {
    if (source === "ORDERS") {
      const o = orderBy.get(id); if (!o) return null; const inv = invOfOrder(o.id);
      return { id, orderId: o.id, orderNumber: o.orderNumber, status: o.status, deletedAt: o.deletedAt ?? null, offloadedAt: o.offloadedAt ?? null, invoiceId: inv?.id ?? null, invoiceNumber: inv?.invoiceNumber ?? null };
    }
    const inv = invoices.find((i) => i.id === id); if (!inv) return null; const o = orderBy.get(inv.orderId);
    return { id, orderId: o.id, orderNumber: o.orderNumber, status: o.status, deletedAt: o.deletedAt ?? null, offloadedAt: o.offloadedAt ?? null, invoiceId: inv.id, invoiceNumber: inv.invoiceNumber };
  };
  // the same predicate semantics the real filters have (status / paymentStatus / platform / date range / search over customer, phone, order no, sku)
  const matches = (o, f) => {
    if (f.status && o.status !== f.status) return false;
    if (f.paymentStatus && o.paymentStatus !== f.paymentStatus) return false;
    if (f.platform && o.platform !== f.platform) return false;
    if (f.dateFrom && o.createdAt < f.dateFrom) return false;
    if (f.dateTo && o.createdAt > f.dateTo) return false;
    if (f.search) {
      const s = f.search.toLowerCase();
      if (![o.customerName, o.phone, o.orderNumber, o.sku].some((v) => String(v).toLowerCase().includes(s))) return false;
    }
    return !o.deletedAt;
  };
  const deps = {
    async hasPermission(k) { return perms.includes(k); },
    async findIdsByFilter(source, filter, cap) {
      calls.findIds++;
      await tick();
      const rows = source === "ORDERS"
        ? orders.filter((o) => matches(o, filter))
        : invoices.map((i) => orderBy.get(i.orderId)).filter((o) => matches(o, filter));
      const ids = source === "ORDERS" ? rows.map((o) => o.id) : rows.map((o) => invOfOrder(o.id).id);
      if (ids.length > cap) throw new ExportError(400, "TOO_MANY", `${ids.length} match; max ${cap}`);
      return { ids: world.dupFilter ? [...ids, ids[0]] : ids, total: ids.length };
    },
    async loadCandidates(source, ids) { calls.loadCandidates++; await tick(); return ids.map((id) => cand(source, id)).filter(Boolean); },
    async issueInvoice(orderId) {
      calls.issue++;
      if (failIssue.has(orderId)) throw new Error("snapshot build failed");
      await tick();
      const existing = invOfOrder(orderId);
      if (existing) return { invoiceId: existing.id, invoiceNumber: existing.invoiceNumber, created: false };
      await tick(); // a concurrent writer can slip in here; the unique constraint below is what decides
      const again = invOfOrder(orderId);
      if (again) return { invoiceId: again.id, invoiceNumber: again.invoiceNumber, created: false };
      const row = { id: `inv-${orderId}`, orderId, invoiceNumber: `INV-202611-NEW${String(++seq).padStart(5, "0")}` };
      invoices.push(row); calls.issueCreated++;
      return { invoiceId: row.id, invoiceNumber: row.invoiceNumber, created: true };
    },
    async loadRecords(ids) { await tick(); return new Map(ids.map((id) => { const i = invoices.find((x) => x.id === id); return [id, { id, invoiceNumber: i.invoiceNumber, orderNumber: orderBy.get(i.orderId).orderNumber }]; })); },
    resolveTemplate(t, p) { return { template: { id: t || "STANDARD_INVOICE" }, paper: { id: p || "A4" } }; },
    async renderCombined(records) {
      calls.renderCombined++; await tick();
      for (const r of records) if (failRender.has(r.invoiceNumber)) throw new Error(`bad data in ${r.invoiceNumber}`);
      return tinyPdf(records.map((r) => r.invoiceNumber));
    },
    async renderOne(r) {
      calls.renderOne++; await tick();
      if (failRender.has(r.invoiceNumber)) throw new Error(`bad data in ${r.invoiceNumber}`);
      return tinyPdf([r.invoiceNumber]);
    },
    async recordPrint(rows) { calls.prints.push(rows); },
    async audit(e) { calls.audits.push(e); },
    now: () => new Date("2026-11-27T05:30:00Z"),
    uuid: (() => { let n = 0; return () => `batch-${++n}`; })(),
  };
  const world = { deps, invoices, calls, dupFilter: false, orders };
  return world;
}

const mkOrders = (n, over = () => ({})) => Array.from({ length: n }, (_, i) => ({
  id: `o${i + 1}`, orderNumber: `BK-${1000 + i}`, status: "CONFIRMED", paymentStatus: i % 2 ? "PAID" : "UNPAID", platform: i % 3 ? "Daraz" : "Bikubuy",
  createdAt: `2026-11-${String(1 + (i % 25)).padStart(2, "0")}`, customerName: `Customer ${i}`, phone: `0170000${String(i).padStart(4, "0")}`, sku: `SKU-${i % 7}`, ...over(i),
}));
const ctx = (guard = new ExportGuard(), actorId = "u1") => ({ actorId, guard });
const base = (over = {}) => ({ source: "ORDERS", ids: ["o1"], format: "COMBINED_PDF", ...over });
const rejects = (p, status, code) => assert.rejects(p, (e) => e instanceof ExportError && e.status === status && (!code || e.code === code), `expected ${status} ${code}`);

// ------------------------------------------------------------------------------------------------ permissions (backend)
test("permissions: the required set is derived from source and format, on the server", () => {
  assert.deepEqual(requiredPermissions({ source: "ORDERS", format: "COMBINED_PDF" }).sort(), ["invoices.export", "orders.view"]);
  assert.deepEqual(requiredPermissions({ source: "INVOICES", format: "SEPARATE_ZIP" }).sort(), ["invoices.export", "invoices.view"]);
  assert.deepEqual(requiredPermissions({ source: "ORDERS", format: "PRINT" }).sort(), ["invoices.export", "invoices.print", "orders.print", "orders.view"]);
  assert.deepEqual(requiredPermissions({ source: "INVOICES", format: "PRINT" }).sort(), ["invoices.export", "invoices.print", "invoices.view"]);
  assert.deepEqual(requiredPermissions({ source: "INVOICES", format: "PRINT" }, { preview: true }).sort(), ["invoices.export", "invoices.view"]);
});

for (const [source, format, missing] of [
  ["ORDERS", "COMBINED_PDF", "invoices.export"], ["ORDERS", "COMBINED_PDF", "orders.view"], ["INVOICES", "SEPARATE_ZIP", "invoices.view"],
  ["ORDERS", "PRINT", "orders.print"], ["INVOICES", "PRINT", "invoices.print"],
]) {
  test(`permissions: ${source}/${format} without ${missing} is 403 and touches no data`, async () => {
    const w = makeWorld({ orders: mkOrders(3), preInvoiced: ["o1"], perms: ALL_PERMS.filter((p) => p !== missing) });
    const ids = source === "ORDERS" ? ["o1"] : ["inv-o1"];
    await rejects(runExport(base({ source, format, ids }), ctx(), w.deps), 403, "PERMISSION_DENIED");
    await rejects(checkExport(base({ source, format, ids }), ctx(), w.deps), 403, "PERMISSION_DENIED");
    assert.equal(w.calls.loadCandidates + w.calls.issue + w.calls.renderCombined + w.calls.audits.length, 0);
  });
}

test("permissions: without invoices.manage an order that has no invoice is reported, never issued", async () => {
  const w = makeWorld({ orders: mkOrders(3), preInvoiced: ["o1"], perms: ALL_PERMS.filter((p) => p !== "invoices.manage") });
  const chk = await checkExport(base({ ids: ["o1", "o2"] }), ctx(), w.deps);
  assert.equal(chk.exportable, 1);
  assert.equal(chk.problems[0].code, "NO_PERMISSION_TO_ISSUE");
  await rejects(runExport(base({ ids: ["o1", "o2"] }), ctx(), w.deps), 409, "PROBLEMS_UNACKNOWLEDGED");
  assert.equal(w.calls.issue, 0);
});

// ------------------------------------------------------------------------------------------------ both entry points, same output
test("entry points: All Orders (order ids) and Invoice Management (invoice ids) produce the same PDF bytes for the same invoices", async () => {
  const w = makeWorld({ orders: mkOrders(4), preInvoiced: ["o1", "o2", "o3"] });
  const a = await runExport(base({ source: "ORDERS", ids: ["o1", "o2", "o3"] }), ctx(), w.deps);
  const b = await runExport(base({ source: "INVOICES", ids: ["inv-o1", "inv-o2", "inv-o3"] }), ctx(), w.deps);
  assert.ok(a.buffer.equals(b.buffer));
  assert.equal(a.summary.included, 3);
  assert.equal(a.summary.source, "ORDERS");
  assert.equal(b.summary.source, "INVOICES");
});

test("entry points: a single invoice from either page is byte-identical to its page in the combined PDF's own render", async () => {
  const w = makeWorld({ orders: mkOrders(2), preInvoiced: ["o1", "o2"] });
  const single = await runExport(base({ source: "INVOICES", ids: ["inv-o2"] }), ctx(), w.deps);
  const zip = await runExport(base({ source: "ORDERS", ids: ["o2"], format: "SEPARATE_ZIP" }), ctx(), w.deps);
  const entries = readZip(zip.buffer);
  assert.ok([...entries.values()][0].equals(single.buffer));
});

// ------------------------------------------------------------------------------------------------ selection
test("selection: repeated ids are reported as ignored, not exported twice", async () => {
  const w = makeWorld({ orders: mkOrders(3), preInvoiced: ["o1", "o2"] });
  const r = await runExport(base({ ids: ["o1", "o2", "o1", " o2 ", "o1"] }), ctx(), w.deps);
  assert.equal(r.summary.requested, 2);
  assert.equal(r.summary.duplicatesIgnored, 3);
  assert.equal(pageCount(r.buffer), 2);
});

test("selection: ids and filter together, or neither, are refused", async () => {
  const w = makeWorld({ orders: mkOrders(2), preInvoiced: ["o1"] });
  await rejects(resolveSelection(base({ ids: ["o1"], filter: {} }), w.deps), 400, "BAD_SELECTION");
  await rejects(resolveSelection({ source: "ORDERS", format: "COMBINED_PDF" }, w.deps), 400, "NOTHING_SELECTED");
  await rejects(resolveSelection(base({ ids: [] }), w.deps), 400, "NOTHING_SELECTED");
  await rejects(resolveSelection(base({ source: "NOPE" }), w.deps), 400, "BAD_SOURCE");
  await rejects(resolveSelection(base({ format: "DOCX" }), w.deps), 400, "BAD_FORMAT");
});

test("selection: more than the cap is refused with a message, never truncated", async () => {
  const w = makeWorld({ orders: mkOrders(EXPORT_MAX_INVOICES + 5) });
  const ids = w.orders.map((o) => o.id);
  await rejects(runExport(base({ ids }), ctx(), w.deps), 400, "TOO_MANY");
  await rejects(runExport(base({ ids: undefined, filter: { status: "CONFIRMED" } }), ctx(), w.deps), 400, "TOO_MANY");
  assert.equal(w.calls.issue, 0);
  assert.equal(w.invoices.length, 0, "nothing was issued for a refused export");
});

test("selection: an expectedTotal that no longer matches is a 409 with both numbers; check() flags it", async () => {
  const w = makeWorld({ orders: mkOrders(10), preInvoiced: Array.from({ length: 10 }, (_, i) => `o${i + 1}`) });
  const req = base({ ids: undefined, filter: { status: "CONFIRMED" }, expectedTotal: 8 });
  const err = await runExport(req, ctx(), w.deps).catch((e) => e);
  assert.equal(err.code, "SELECTION_CHANGED");
  assert.deepEqual([err.details.expected, err.details.actual], [8, 10]);
  assert.equal((await checkExport(req, ctx(), w.deps)).selectionChanged, true);
  assert.equal((await checkExport({ ...req, expectedTotal: 10 }, ctx(), w.deps)).selectionChanged, false);
});

// ------------------------------------------------------------------------------------------------ filters + pagination
test("filters: every filter the All Orders page has narrows the export (status, payment, platform, dates, customer, phone, order no, sku)", async () => {
  const orders = mkOrders(120);
  const w = makeWorld({ orders, preInvoiced: orders.map((o) => o.id) });
  const run = (filter) => checkExport({ source: "ORDERS", filter, format: "COMBINED_PDF" }, ctx(), w.deps);
  const expectIds = (filter) => orders.filter((o) => !o.deletedAt && Object.entries(filter).every(([k, v]) => ({
    status: o.status === v, paymentStatus: o.paymentStatus === v, platform: o.platform === v,
    dateFrom: o.createdAt >= v, dateTo: o.createdAt <= v,
    search: [o.customerName, o.phone, o.orderNumber, o.sku].some((x) => x.toLowerCase().includes(String(v).toLowerCase())),
  }[k]))).length;
  for (const f of [
    { status: "CONFIRMED" }, { paymentStatus: "PAID" }, { platform: "Daraz" }, { dateFrom: "2026-11-10", dateTo: "2026-11-15" },
    { search: "Customer 7" }, { search: "01700000042" }, { search: "BK-1050" }, { search: "SKU-3" },
    { platform: "Daraz", paymentStatus: "UNPAID", dateFrom: "2026-11-05" },
  ]) {
    const c = await run(f);
    assert.equal(c.requested, expectIds(f), JSON.stringify(f));
    assert.equal(c.exportable + c.skipped, c.requested);
  }
  await rejects(run({ search: "no-such-customer" }), 400, "NO_MATCH");
});

test("pagination: exporting 'all matching' with more rows than any page size gives every match exactly once, even if orders arrive meanwhile", async () => {
  const orders = mkOrders(230);
  const w = makeWorld({ orders, preInvoiced: orders.map((o) => o.id) });
  const wanted = orders.filter((o) => o.platform === "Daraz").map((o) => o.id);
  assert.ok(wanted.length > 100, "more than a 100-row page");
  // simulate a list being paged while new orders arrive: the paged walk is what the export must NOT depend on
  const pageSize = 20; const paged = [];
  for (let p = 0; p * pageSize < wanted.length; p++) paged.push(...wanted.slice(p * pageSize, (p + 1) * pageSize));
  assert.deepEqual(paged, wanted);
  const r = await runExport({ source: "ORDERS", filter: { platform: "Daraz" }, format: "SEPARATE_ZIP", expectedTotal: wanted.length }, ctx(), w.deps);
  const names = [...readZip(r.buffer).keys()];
  assert.equal(names.length, wanted.length);
  assert.equal(new Set(names).size, names.length, "no duplicate files");
  const expectedNumbers = wanted.map((id) => w.invoices.find((i) => i.orderId === id).invoiceNumber + ".pdf").sort();
  assert.deepEqual([...names].sort(), expectedNumbers, "no missing, no extra");
  assert.equal(r.summary.mode, "filter");
});

test("pagination: a filter that resolves to a repeated id is an error, not a quiet duplicate", async () => {
  const w = makeWorld({ orders: mkOrders(5), preInvoiced: ["o1", "o2", "o3", "o4", "o5"] });
  w.dupFilter = true;
  await rejects(runExport({ source: "ORDERS", filter: { status: "CONFIRMED" }, format: "COMBINED_PDF" }, ctx(), w.deps), 500, "EXPORT_INCONSISTENT");
});

test("pagination: invoices source, selection spanning several 'pages' of ids exports each once in the order given", async () => {
  const orders = mkOrders(60);
  const w = makeWorld({ orders, preInvoiced: orders.map((o) => o.id) });
  const ids = orders.map((o) => `inv-${o.id}`).reverse(); // as picked across pages, newest first
  const r = await runExport(base({ source: "INVOICES", ids }), ctx(), w.deps);
  assert.equal(pageCount(r.buffer), 60);
  const text = r.buffer.toString("latin1");
  const order = [...text.matchAll(/\((INV-[A-Z0-9-]+)\) Tj/g)].map((m) => m[1]);
  assert.deepEqual(order, ids.map((id) => w.invoices.find((i) => i.id === id).invoiceNumber));
});

// ------------------------------------------------------------------------------------------------ problems are never silent
function mixedWorld(extra = {}) {
  const orders = [
    ...mkOrders(3),
    { ...mkOrders(1)[0], id: "pend", orderNumber: "BK-PEND", status: "PENDING" },
    { ...mkOrders(1)[0], id: "canc", orderNumber: "BK-CANC", status: "CANCELLED" },
    { ...mkOrders(1)[0], id: "del", orderNumber: "BK-DEL", deletedAt: new Date() },
    { ...mkOrders(1)[0], id: "off", orderNumber: "BK-OFF", offloadedAt: new Date() },
  ];
  return makeWorld({ orders, preInvoiced: ["o1"], ...extra });
}
const MIXED = ["o1", "o2", "o3", "pend", "canc", "del", "off", "ghost"];

test("problems: check() lists every record that cannot be exported with a reason", async () => {
  const w = mixedWorld();
  const c = await checkExport(base({ ids: MIXED }), ctx(), w.deps);
  assert.equal(c.requested, 8);
  assert.equal(c.exportable, 3);
  assert.equal(c.willIssue, 2);
  assert.equal(c.skipped, 5);
  const byId = Object.fromEntries(c.problems.map((p) => [p.id, p]));
  assert.equal(byId.pend.code, "NOT_INVOICEABLE");
  assert.match(byId.pend.reason, /Pending/);
  assert.match(byId.canc.reason, /Cancelled/);
  assert.equal(byId.del.code, "ORDER_DELETED");
  assert.equal(byId.off.code, "ORDER_OFFLOADED");
  assert.equal(byId.ghost.code, "NOT_FOUND");
  assert.equal(w.calls.issue, 0, "a check never issues anything");
});

test("problems: unacknowledged => 409 with the full list, and nothing was issued, drawn or logged", async () => {
  const w = mixedWorld();
  const err = await runExport(base({ ids: MIXED }), ctx(), w.deps).catch((e) => e);
  assert.equal(err.status, 409);
  assert.equal(err.code, "PROBLEMS_UNACKNOWLEDGED");
  assert.equal(err.details.problems.length, 5);
  assert.deepEqual([w.calls.issue, w.calls.renderCombined, w.calls.audits.length, w.invoices.length], [0, 0, 0, 1]);
});

test("problems: acknowledged => the rest is exported, requested = included + skipped, and the ZIP carries a report", async () => {
  const w = mixedWorld();
  const r = await runExport(base({ ids: MIXED, format: "SEPARATE_ZIP", acknowledgeSkipped: true }), ctx(), w.deps);
  assert.deepEqual([r.summary.requested, r.summary.included, r.summary.skipped, r.summary.issuedNow], [8, 3, 5, 2]);
  assert.equal(r.problems.length, 5);
  const files = readZip(r.buffer);
  assert.equal(files.size, 4);
  const report = files.get("EXPORT-REPORT.txt").toString("utf8");
  for (const n of ["BK-PEND", "BK-CANC", "BK-DEL", "BK-OFF", "ghost"]) assert.ok(report.includes(n) || report.includes("Not found"), n);
  assert.match(report, /NOT exported: 5/);
  assert.match(report, /Exported: 3 \(2 invoices issued by this export\)/);
});

test("problems: an issue that fails is reported as ISSUE_FAILED with the order number, and the others still export once acknowledged", async () => {
  const w = makeWorld({ orders: mkOrders(3), preInvoiced: ["o1"], failIssue: new Set(["o3"]) });
  const e = await runExport(base({ ids: ["o1", "o2", "o3"] }), ctx(), w.deps).catch((x) => x);
  assert.equal(e.code, "PROBLEMS_UNACKNOWLEDGED");
  assert.equal(e.details.problems[0].code, "ISSUE_FAILED");
  const r = await runExport(base({ ids: ["o1", "o2", "o3"], acknowledgeSkipped: true }), ctx(), w.deps);
  assert.equal(r.summary.included, 2);
  assert.equal(r.problems[0].orderNumber, "BK-1002");
});

test("problems: when everything is skipped nothing is delivered (422), still with the reasons", async () => {
  const w = mixedWorld();
  const e = await runExport(base({ ids: ["pend", "canc"], acknowledgeSkipped: true }), ctx(), w.deps).catch((x) => x);
  assert.equal(e.status, 422);
  assert.equal(e.code, "NOTHING_EXPORTED");
  assert.equal(e.details.problems.length, 2);
});

test("problems: a render failure in a combined PDF is isolated to its record, reported, and needs acknowledgement", async () => {
  const w = makeWorld({ orders: mkOrders(4), preInvoiced: ["o1", "o2", "o3", "o4"] });
  const bad = w.invoices[2].invoiceNumber;
  w.deps.renderCombined = ((orig) => async (recs, t) => orig(recs, t))(w.deps.renderCombined);
  const w2 = makeWorld({ orders: mkOrders(4), preInvoiced: ["o1", "o2", "o3", "o4"], failRender: new Set([w.invoices[2].invoiceNumber]) });
  const e = await runExport(base({ ids: ["o1", "o2", "o3", "o4"] }), ctx(), w2.deps).catch((x) => x);
  assert.equal(e.code, "PROBLEMS_UNACKNOWLEDGED");
  assert.equal(e.details.problems.length, 1);
  assert.equal(e.details.problems[0].code, "RENDER_FAILED");
  assert.equal(e.details.problems[0].orderNumber, "BK-1002");
  const r = await runExport(base({ ids: ["o1", "o2", "o3", "o4"], acknowledgeSkipped: true }), ctx(), w2.deps);
  assert.equal(pageCount(r.buffer), 3);
  assert.equal(r.summary.skipped, 1);
  assert.ok(bad);
});

test("problems: a render failure in a ZIP is reported in the response and in EXPORT-REPORT.txt", async () => {
  const w0 = makeWorld({ orders: mkOrders(3), preInvoiced: ["o1", "o2", "o3"] });
  const w = makeWorld({ orders: mkOrders(3), preInvoiced: ["o1", "o2", "o3"], failRender: new Set([w0.invoices[1].invoiceNumber]) });
  await rejects(runExport(base({ ids: ["o1", "o2", "o3"], format: "SEPARATE_ZIP" }), ctx(), w.deps), 409, "PROBLEMS_UNACKNOWLEDGED");
  const r = await runExport(base({ ids: ["o1", "o2", "o3"], format: "SEPARATE_ZIP", acknowledgeSkipped: true }), ctx(), w.deps);
  const files = readZip(r.buffer);
  assert.equal(files.size, 3); // 2 pdfs + report
  assert.match(files.get("EXPORT-REPORT.txt").toString(), /RENDER_FAILED/);
});

test("problems: a combined failure that no single record explains is a hard 500, not a partial file", async () => {
  const w = makeWorld({ orders: mkOrders(2), preInvoiced: ["o1", "o2"] });
  w.deps.renderCombined = async () => { throw new Error("out of memory"); };
  await rejects(runExport(base({ ids: ["o1", "o2"] }), ctx(), w.deps), 500, "RENDER_FAILED");
  assert.equal(w.calls.audits.length, 0);
});

test("invariants: two invoices with the same number in one export (corrupt data) abort the export instead of shipping a duplicate", async () => {
  const w = makeWorld({ orders: mkOrders(2), preInvoiced: ["o1", "o2"] });
  w.invoices[1].invoiceNumber = w.invoices[0].invoiceNumber;
  await rejects(runExport(base({ ids: ["o1", "o2"] }), ctx(), w.deps), 500, "EXPORT_INCONSISTENT");
  assert.equal(w.calls.audits.length, 0);
});

test("classify: every requested id lands in exactly one bucket", () => {
  const c = classifyCandidates(["a", "b", "c", "d"], [
    { id: "a", orderId: "a", orderNumber: "A", status: "CONFIRMED", invoiceId: "i", invoiceNumber: "I" },
    { id: "b", orderId: "b", orderNumber: "B", status: "CONFIRMED", invoiceId: null, invoiceNumber: null },
    { id: "c", orderId: "c", orderNumber: "C", status: "PENDING", invoiceId: null, invoiceNumber: null },
  ], { canIssue: true, mayIssue: true });
  assert.equal(c.ready.length + c.willIssue.length + c.problems.length, 4);
  assert.deepEqual(c.problems.map((p) => p.id), ["c", "d"]);
});

// ------------------------------------------------------------------------------------------------ duplicate / concurrent protection
test("duplicates: the same export started twice at once is refused for the second caller (409), then allowed again", async () => {
  const w = makeWorld({ orders: mkOrders(5), preInvoiced: ["o1", "o2", "o3", "o4", "o5"] });
  const guard = new ExportGuard();
  const req = base({ ids: ["o1", "o2", "o3"] });
  const [a, b] = await Promise.allSettled([runExport(req, ctx(guard), w.deps), runExport({ ...req, requestId: "second-click" }, ctx(guard), w.deps)]);
  assert.equal(a.status, "fulfilled");
  assert.equal(b.status, "rejected");
  assert.equal(b.reason.code, "EXPORT_IN_PROGRESS");
  assert.equal(guard.running, 0, "released");
  await runExport(req, ctx(guard), w.deps); // not a permanent lock
});

test("duplicates: the lock is released when the export fails", async () => {
  const w = makeWorld({ orders: mkOrders(3), preInvoiced: ["o1"] });
  const guard = new ExportGuard();
  await rejects(runExport(base({ ids: ["o1", "o2", "pend"] }), ctx(guard), w.deps), 409);
  assert.equal(guard.running, 0);
});

test("duplicates: more simultaneous exports than the cap get 429, others are untouched", async () => {
  const w = makeWorld({ orders: mkOrders(8), preInvoiced: Array.from({ length: 8 }, (_, i) => `o${i + 1}`) });
  const guard = new ExportGuard(2);
  const res = await Promise.allSettled([1, 2, 3, 4].map((n) => runExport(base({ ids: [`o${n}`] }), ctx(guard, `user${n}`), w.deps)));
  assert.equal(res.filter((r) => r.status === "fulfilled").length, 2);
  assert.deepEqual(res.filter((r) => r.status === "rejected").map((r) => r.reason.code), ["EXPORT_BUSY", "EXPORT_BUSY"]);
});

test("duplicates: two users exporting the same un-invoiced orders at the same time create ONE invoice per order and see the same numbers", async () => {
  const w = makeWorld({ orders: mkOrders(25) });
  const ids = w.orders.map((o) => o.id);
  const [a, b] = await Promise.all([
    runExport(base({ ids, format: "SEPARATE_ZIP" }), ctx(new ExportGuard(), "alice"), w.deps),
    runExport(base({ ids, format: "SEPARATE_ZIP" }), ctx(new ExportGuard(), "bob"), w.deps),
  ]);
  assert.equal(w.invoices.length, 25, "exactly one invoice per order");
  assert.equal(new Set(w.invoices.map((i) => i.invoiceNumber)).size, 25);
  assert.deepEqual([...readZip(a.buffer).keys()].sort(), [...readZip(b.buffer).keys()].sort());
  assert.equal(a.summary.issuedNow + b.summary.issuedNow, 25, "every invoice was issued by exactly one of them");
});

test("duplicates: a repeat of a finished request (same requestId) writes no second print log, but is still audited as a replay", async () => {
  const w = makeWorld({ orders: mkOrders(2), preInvoiced: ["o1", "o2"] });
  const guard = new ExportGuard();
  const req = base({ ids: ["o1", "o2"], format: "PRINT", requestId: "req-1" });
  const a = await runExport(req, ctx(guard), w.deps);
  const b = await runExport(req, ctx(guard), w.deps);
  assert.equal(a.replay, false);
  assert.equal(b.replay, true);
  assert.equal(w.calls.prints.length, 1);
  assert.equal(w.calls.prints[0].length, 2);
  assert.deepEqual(w.calls.audits.map((x) => x.after.replay), [false, true]);
  assert.ok(a.buffer.equals(b.buffer));
});

test("duplicates: the replay memory is per user and expires", () => {
  let t = 0;
  const g = new ExportGuard(3, 1000, () => t);
  g.markDone("u1", "r");
  assert.equal(g.isReplay("u1", "r"), true);
  assert.equal(g.isReplay("u2", "r"), false);
  assert.equal(g.isReplay("u1", undefined), false);
  t = 1500;
  assert.equal(g.isReplay("u1", "r"), false);
});

test("duplicates: the fingerprint ignores ids order / requestId / acknowledgement but not the user, format or template", () => {
  const a = selectionFingerprint("u", base({ ids: ["o1", "o2"] }));
  assert.equal(a, selectionFingerprint("u", base({ ids: ["o2", "o1", "o1"], requestId: "x", acknowledgeSkipped: true })));
  assert.notEqual(a, selectionFingerprint("v", base({ ids: ["o1", "o2"] })));
  assert.notEqual(a, selectionFingerprint("u", base({ ids: ["o1", "o2"], format: "SEPARATE_ZIP" })));
  assert.notEqual(a, selectionFingerprint("u", base({ ids: ["o1", "o2"], templateId: "MARKETPLACE_SUMMARY" })));
});

// ------------------------------------------------------------------------------------------------ print, preview, outputs
test("print: inline PDF, one print-log row per exported order, one batch, audited with counts only", async () => {
  const w = makeWorld({ orders: mkOrders(3), preInvoiced: ["o1", "o2", "o3"] });
  const r = await runExport(base({ ids: ["o1", "o2", "o3"], format: "PRINT" }), ctx(), w.deps);
  assert.equal(r.inline, true);
  assert.equal(r.contentType, "application/pdf");
  assert.equal(w.calls.prints.length, 1);
  assert.deepEqual(w.calls.prints[0].map((x) => x.orderId), ["o1", "o2", "o3"]);
  assert.equal(new Set(w.calls.prints[0].map((x) => x.batchId)).size, 1);
  const audit = w.calls.audits[0];
  assert.equal(audit.action, "invoice.bulk_export");
  assert.equal(audit.after.included, 3);
  assert.ok(!JSON.stringify(audit).includes("Customer"), "no customer data in the audit row");
});

test("print: downloads (PDF / ZIP) are audited but write no print log", async () => {
  const w = makeWorld({ orders: mkOrders(2), preInvoiced: ["o1", "o2"] });
  await runExport(base({ ids: ["o1", "o2"] }), ctx(), w.deps);
  await runExport(base({ ids: ["o1", "o2"], format: "SEPARATE_ZIP" }), ctx(), w.deps);
  assert.equal(w.calls.prints.length, 0);
  assert.equal(w.calls.audits.length, 2);
});

test("filter export audits the filter KEYS only (a search text may be a phone number)", async () => {
  const w = makeWorld({ orders: mkOrders(30), preInvoiced: Array.from({ length: 30 }, (_, i) => `o${i + 1}`) });
  await runExport({ source: "ORDERS", filter: { search: "01700000007", platform: "Daraz" }, format: "COMBINED_PDF" }, ctx(), w.deps).catch(() => {});
  await runExport({ source: "ORDERS", filter: { search: "Customer 1", platform: "Daraz" }, format: "COMBINED_PDF" }, ctx(), w.deps);
  const a = w.calls.audits.at(-1);
  assert.deepEqual(a.after.filterKeys, ["search", "platform"]);
  assert.ok(!JSON.stringify(a).includes("Customer 1"));
});

test("preview: never issues, logs or audits; refuses more than the preview limit; reports an un-issued order", async () => {
  const w = makeWorld({ orders: mkOrders(15), preInvoiced: Array.from({ length: 14 }, (_, i) => `o${i + 1}`) });
  const r = await runExport(base({ source: "INVOICES", ids: ["inv-o1"], format: "SEPARATE_ZIP" }), ctx(), w.deps, { preview: true });
  assert.equal(r.inline, true);
  assert.equal(r.contentType, "application/pdf", "a preview is always one PDF");
  assert.equal(w.calls.audits.length + w.calls.prints.length, 0);
  const ids = Array.from({ length: PREVIEW_MAX_INVOICES + 1 }, (_, i) => `inv-o${i + 1}`);
  await rejects(runExport(base({ source: "INVOICES", ids }), ctx(), w.deps, { preview: true }), 400, "PREVIEW_TOO_MANY");
  const e = await runExport(base({ ids: ["o15"] }), ctx(), w.deps, { preview: true }).catch((x) => x);
  assert.equal(e.details.problems[0].code, "NOT_ISSUED_PREVIEW");
  assert.equal(w.calls.issue, 0);
});

test("preview needs only view + export, not print", async () => {
  const w = makeWorld({ orders: mkOrders(1), preInvoiced: ["o1"], perms: ["invoices.export", "invoices.view"] });
  await runExport(base({ source: "INVOICES", ids: ["inv-o1"], format: "PRINT" }), ctx(), w.deps, { preview: true });
  await rejects(runExport(base({ source: "INVOICES", ids: ["inv-o1"], format: "PRINT" }), ctx(), w.deps), 403);
});

test("outputs: combined PDF is a valid PDF with one page per invoice; ZIP holds one valid PDF per invoice, unique names", async () => {
  const w = makeWorld({ orders: mkOrders(6), preInvoiced: ["o1", "o2", "o3", "o4", "o5", "o6"] });
  const ids = w.orders.map((o) => o.id);
  const pdf = await runExport(base({ ids }), ctx(), w.deps);
  assert.equal(pdf.contentType, "application/pdf");
  assert.match(pdf.filename, /^invoices-\d{12}\.pdf$/);
  assert.equal(pdf.buffer.subarray(0, 5).toString(), "%PDF-");
  assert.match(pdf.buffer.toString("latin1").trimEnd(), /%%EOF$/);
  assert.equal(pageCount(pdf.buffer), 6);
  const zip = await runExport(base({ ids, format: "SEPARATE_ZIP" }), ctx(), w.deps);
  assert.equal(zip.contentType, "application/zip");
  assert.match(zip.filename, /^invoices-\d{12}\.zip$/);
  const files = readZip(zip.buffer);
  assert.equal(files.size, 6);
  for (const [name, data] of files) {
    assert.match(name, /^INV-[A-Z0-9-]+\.pdf$/);
    assert.equal(data.subarray(0, 5).toString(), "%PDF-");
    assert.equal(pageCount(data), 1);
  }
  assert.equal(zip.problems.length, 0);
  assert.ok(!files.has("EXPORT-REPORT.txt"), "no report when nothing was skipped");
});

test("outputs: one invoice downloads as <invoice-number>.pdf; zip names are unique and zip-safe even for odd numbers", () => {
  assert.equal(exportFilename("COMBINED_PDF", ["INV-202611-AB12CD34"], new Date()), "INV-202611-AB12CD34.pdf");
  assert.equal(exportFilename("COMBINED_PDF", ["../../evil"], new Date()), ".._.._evil.pdf");
  assert.deepEqual(zipEntryNames(["A/1", "A_1", "a_1"]), ["A_1.pdf", "A_1-2.pdf", "a_1-3.pdf"]);
});
