// Run with: npm run test:invoice-export
// 12CC - source-level wiring checks for the parts that need Nest / Prisma to execute (those are covered by the pure core tests
// above and by invoice-export.spec.ts under jest): one shared filter definition, one shared renderer, backend permissions, routes.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildInvoiceWhere, buildInvoiceOrderBy, normalizeInvoiceListQuery } from "../invoice-query.util.ts";
import { PERMISSION_CATALOG, DEFAULT_ROLE_PERMISSIONS } from "../../rbac/permission-catalog.ts";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const orders = read("../../orders/orders.service.ts");
const exporter = read("./invoice-export.service.ts");
const controller = read("./invoice-export.controller.ts");
const printSvc = read("../../print/print.service.ts");
const docSvc = read("../invoice-document.service.ts");
const invoices = read("../invoices.service.ts");

test("filters: the All Orders list and the export build their where from the SAME buildListWhere()", () => {
  assert.match(orders, /buildListWhere\(params\?: \{/);
  assert.equal((orders.match(/this\.buildListWhere\(params\)/g) || []).length, 2, "findAll + findIdsForExport");
  assert.match(orders, /async findIdsForExport\(/);
  // one un-paged query: no skip / page in the id resolver
  const body = orders.slice(orders.indexOf("async findIdsForExport("), orders.indexOf("async findByCustomer("));
  assert.ok(!/skip:|page\b/.test(body), "the id resolver must not page");
  assert.match(body, /orderBy: \[\{ createdAt: 'desc' \}, \{ id: 'desc' \}\]/);
  assert.match(body, /BadRequestException/); // over the cap => refusal, not truncation
});

test("filters: the invoice export uses the very where / orderBy of GET /invoices, un-paged, id as last sort key", () => {
  assert.match(exporter, /buildInvoiceWhere\(q\)/);
  assert.match(exporter, /buildInvoiceOrderBy\(q\)/);
  assert.match(exporter, /normalizeInvoiceListQuery/);
  const q = normalizeInvoiceListQuery({ search: "BK-1", paymentStatus: "PAID", orderStatus: "COMPLETED", platform: "Daraz", dateFrom: "2026-11-01", dateTo: "2026-11-30", minTotal: "100", maxTotal: "900", sortBy: "total", sortOrder: "asc" });
  const where = JSON.stringify(buildInvoiceWhere(q));
  for (const needle of ["BK-1", "PAID", "COMPLETED", "Daraz", "deletedAt"]) assert.ok(where.includes(needle), needle);
  const ob = buildInvoiceOrderBy(q);
  assert.deepEqual(ob.at(-1), { id: "asc" });
  assert.ok(!("take" in q) && !("skip" in q));
});

test("rendering: one InvoiceDocumentService draws every invoice-type document (print, export, preview)", () => {
  assert.match(docSvc, /class InvoiceDocumentService/);
  assert.match(exporter, /this\.documents\.renderCombined/);
  assert.match(exporter, /this\.documents\.renderOne/);
  assert.match(printSvc, /this\.documents\.renderCombined/);
  assert.ok(!/renderMarketplaceSummaryPdf/.test(printSvc), "print.service no longer draws invoice templates itself");
  assert.ok(!/renderInvoicesPdf|renderInvoicePdf/.test(exporter), "the export never calls a pdf renderer directly");
});

test("issuing: the export issues through the idempotent issueForOrderDetailed (unique orderId + ON CONFLICT), never an insert of its own", () => {
  assert.match(exporter, /issueForOrderDetailed\(orderId, \{ actorId, via: 'EXPORT' \}\)/);
  assert.ok(!/invoice\.create\(|invoice\.createMany\(/.test(exporter));
  assert.match(invoices, /async issueForOrderDetailed\(/);
  assert.match(invoices, /issueInvoiceOnce\(/);
});

test("permissions: every route is role + permission gated, and the service re-checks on the backend", () => {
  assert.equal((controller.match(/@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN, Role\.STAFF\)/g) || []).length, 4);
  assert.equal((controller.match(/@RequirePermissions\('invoices\.export'\)/g) || []).length, 4);
  assert.match(controller, /@Controller\('invoice-export'\)/);
  assert.match(exporter, /userHasAnyPermission\(actorId, \[key\]\)/);
  assert.match(exporter, /!!actorId &&/, "no user id => no permission");
});

test("permissions: the keys the export needs exist in the catalog and the default Admin / Staff roles", () => {
  const keys = PERMISSION_CATALOG.map((p) => p.key);
  for (const k of ["invoices.export", "invoices.view", "invoices.print", "invoices.manage", "orders.view", "orders.print"]) {
    assert.ok(keys.includes(k), k);
    assert.ok(DEFAULT_ROLE_PERMISSIONS["admin"].includes(k), `admin ${k}`);
  }
});

test("module: registered once, imports Invoices + Orders + Rbac; CORS exposes the X-Export-* headers the UI reads", () => {
  const app = read("../../../app.module.ts");
  assert.equal((app.match(/InvoiceExportModule/g) || []).length, 2);
  const main = read("../../../main.ts");
  for (const h of ["X-Export-Requested", "X-Export-Included", "X-Export-Issued", "X-Export-Skipped"]) assert.ok(main.includes(h), h);
  assert.match(read("./invoice-export.module.ts"), /imports: \[InvoicesModule, OrdersModule, RbacModule\]/);
});

test("DTO: filters of both pages are whitelisted and the id list is capped", () => {
  const dto = read("./dto/invoice-export.dto.ts");
  for (const f of ["search", "status", "orderStatus", "paymentStatus", "platform", "sku", "dateFrom", "dateTo", "minTotal", "maxTotal", "sourcePlatform"]) {
    assert.match(dto, new RegExp(`${f}\\?: string`), f);
  }
  assert.match(dto, /@ArrayMaxSize\(EXPORT_MAX_INVOICES/);
  assert.match(dto, /acknowledgeSkipped/);
  assert.match(dto, /expectedTotal/);
});
