// Run with: npm run test:invoices-f3
// (plain Node: node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/invoices/invoice-f3.test.mjs)
// 12C-A-F3: collision-safe issuing, audit entry builders, permission catalog. No database: the fake store below models the two
// UNIQUE constraints of "invoices" (orderId, invoiceNumber) and PostgreSQL's ON CONFLICT DO NOTHING semantics, including a
// second writer that only learns about a conflict after an `await` (i.e. a real interleaving).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  generateInvoiceNumber, issueInvoiceOnce, InvoiceIssueExhaustedError, INVOICE_ISSUE_MAX_ATTEMPTS, INVOICE_NUMBER_SUFFIX_LENGTH,
} from "./invoice-issue.core.ts";
import {
  invoiceIssuedAudit, invoicesBulkGeneratedAudit, invoiceUpdatedAudit, invoiceExportAudit, invoiceDeleteRefusedAudit,
  safeUrlForAudit, INVOICE_AUDIT_ACTIONS, INVOICE_AUDIT_MODULE,
} from "./invoice-audit.util.ts";
import { PERMISSION_CATALOG, DEFAULT_ROLE_PERMISSIONS } from "../rbac/permission-catalog.ts";

const tick = () => new Promise((r) => setImmediate(r));

/** In-memory "invoices" table. `rows` only holds COMMITTED rows; inserts become visible after a tick (interleaving). */
function fakeStore({ preloaded = [] } = {}) {
  const rows = [...preloaded];
  const calls = { createMany: 0, findUnique: 0 };
  const client = {
    invoice: {
      async findUnique({ where }) {
        calls.findUnique++;
        await tick();
        return rows.find((r) => r.orderId === where.orderId) ?? null;
      },
      async createMany({ data, skipDuplicates }) {
        assert.equal(skipDuplicates, true, "must be ON CONFLICT DO NOTHING, never a plain INSERT");
        calls.createMany++;
        await tick(); // another writer can run between our read and our write
        let count = 0;
        for (const d of data) {
          const clash = rows.some((r) => r.orderId === d.orderId || r.invoiceNumber === d.invoiceNumber);
          if (clash) continue; // DO NOTHING: no throw, so a surrounding transaction stays usable
          rows.push({ id: `inv-${rows.length + 1}`, createdAt: new Date(), ...d });
          count++;
        }
        return { count };
      },
    },
  };
  return { client, rows, calls };
}

// ------------------------------------------------------------------------------------------------ number format
test("number: INV-YYYYMM-<8 unambiguous symbols>, never equal in shape to a legacy 5-char number", () => {
  const n = generateInvoiceNumber(new Date(2026, 10, 25));
  assert.match(n, /^INV-202611-[A-HJKMNP-Z2-9]{8}$/);
  assert.equal(n.split("-")[2].length, INVOICE_NUMBER_SUFFIX_LENGTH);
  assert.notEqual(INVOICE_NUMBER_SUFFIX_LENGTH, 5, "legacy numbers have a 5-char suffix, so old and new can never collide");
});

test("number: 20,000 draws are all distinct and the source is the injected / crypto picker, not Math.random", () => {
  const seen = new Set();
  for (let i = 0; i < 20000; i++) seen.add(generateInvoiceNumber(new Date(2026, 0, 1)));
  assert.equal(seen.size, 20000);
  const original = Math.random;
  Math.random = () => { throw new Error("Math.random must not be used"); };
  try { generateInvoiceNumber(); } finally { Math.random = original; }
  assert.equal(generateInvoiceNumber(new Date(2026, 0, 1), () => 0), "INV-202601-AAAAAAAA");
});

// ------------------------------------------------------------------------------------------------ issuing
test("issue: creates once and reports created=true", async () => {
  const { client, rows } = fakeStore();
  const r = await issueInvoiceOnce(client, { orderId: "o1", snapshot: { v: 1 } });
  assert.equal(r.created, true);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].snapshot, { v: 1 });
  assert.match(r.invoice.invoiceNumber, /^INV-\d{6}-/);
});

test("issue: an existing invoice is returned untouched (created=false, no insert attempted)", async () => {
  const existing = { id: "i0", orderId: "o1", invoiceNumber: "INV-202610-AAAAA", snapshot: { frozen: true } };
  const { client, rows, calls } = fakeStore({ preloaded: [existing] });
  const r = await issueInvoiceOnce(client, { orderId: "o1", snapshot: { v: 2 } });
  assert.equal(r.created, false);
  assert.equal(r.invoice, existing);
  assert.equal(calls.createMany, 0);
  assert.deepEqual(rows[0].snapshot, { frozen: true }, "issued snapshot is never rewritten");
});

test("issue: 25 concurrent requests for ONE order => exactly one invoice, one winner, everyone gets the same row", async () => {
  const { client, rows } = fakeStore();
  const results = await Promise.all(Array.from({ length: 25 }, () => issueInvoiceOnce(client, { orderId: "o1", snapshot: { v: 1 } })));
  assert.equal(rows.length, 1);
  assert.equal(results.filter((r) => r.created).length, 1, "only the winner writes the 'issued' audit row");
  assert.equal(new Set(results.map((r) => r.invoice.id)).size, 1);
  assert.equal(new Set(results.map((r) => r.invoice.invoiceNumber)).size, 1);
});

test("issue: 200 orders issued concurrently => 200 invoices, 200 distinct numbers, unique per order", async () => {
  const { client, rows } = fakeStore();
  const results = await Promise.all(Array.from({ length: 200 }, (_, i) => issueInvoiceOnce(client, { orderId: `o${i}`, snapshot: {} })));
  assert.equal(rows.length, 200);
  assert.equal(new Set(rows.map((r) => r.invoiceNumber)).size, 200);
  assert.equal(new Set(rows.map((r) => r.orderId)).size, 200);
  assert.ok(results.every((r) => r.created));
});

test("issue: a colliding NUMBER is redrawn (different order, same number) and nothing throws", async () => {
  const taken = { id: "i0", orderId: "other", invoiceNumber: "INV-202611-SAMESAME", snapshot: {} };
  const { client, rows } = fakeStore({ preloaded: [taken] });
  const numbers = ["INV-202611-SAMESAME", "INV-202611-SAMESAME", "INV-202611-FRESHONE"];
  const r = await issueInvoiceOnce(client, { orderId: "o1", snapshot: {}, nextNumber: () => numbers.shift() });
  assert.equal(r.created, true);
  assert.equal(r.invoice.invoiceNumber, "INV-202611-FRESHONE");
  assert.equal(rows.length, 2);
});

test("issue: number collision AND concurrent same-order winner at once still ends with one invoice for the order", async () => {
  const taken = { id: "i0", orderId: "other", invoiceNumber: "INV-202611-DUPDUPDU", snapshot: {} };
  const { client, rows } = fakeStore({ preloaded: [taken] });
  const dup = () => "INV-202611-DUPDUPDU";
  const results = await Promise.all([
    issueInvoiceOnce(client, { orderId: "o1", snapshot: {}, nextNumber: (() => { const q = [dup(), "INV-202611-AAAAAAA2"]; return () => q.shift() ?? "INV-202611-AAAAAAA3"; })() }),
    issueInvoiceOnce(client, { orderId: "o1", snapshot: {}, nextNumber: (() => { const q = [dup(), "INV-202611-BBBBBBB2"]; return () => q.shift() ?? "INV-202611-BBBBBBB3"; })() }),
  ]);
  assert.equal(rows.filter((r) => r.orderId === "o1").length, 1);
  assert.equal(results.filter((r) => r.created).length, 1);
  assert.equal(results[0].invoice.id, results[1].invoice.id);
});

test("issue: gives up with a typed error after the attempt budget (never loops forever, never throws a raw P2002)", async () => {
  const taken = { id: "i0", orderId: "other", invoiceNumber: "INV-202611-STUCKSTU", snapshot: {} };
  const { client, rows, calls } = fakeStore({ preloaded: [taken] });
  await assert.rejects(
    issueInvoiceOnce(client, { orderId: "o1", snapshot: {}, nextNumber: () => "INV-202611-STUCKSTU" }),
    (e) => e instanceof InvoiceIssueExhaustedError && e.attempts === INVOICE_ISSUE_MAX_ATTEMPTS && e.orderId === "o1",
  );
  assert.equal(calls.createMany, INVOICE_ISSUE_MAX_ATTEMPTS);
  assert.equal(rows.length, 1);
});

test("issue: works inside a transaction-like client - a conflict never throws, so the 'transaction' stays usable", async () => {
  const { client } = fakeStore({ preloaded: [{ id: "i0", orderId: "o0", invoiceNumber: "INV-202611-AAAAAAAA", snapshot: {} }] });
  let aborted = false;
  const tx = { invoice: { ...client.invoice, async createMany(a) { try { return await client.invoice.createMany(a); } catch (e) { aborted = true; throw e; } } } };
  await issueInvoiceOnce(tx, { orderId: "o0", snapshot: {} });
  await issueInvoiceOnce(tx, { orderId: "o1", snapshot: {}, nextNumber: (() => { const q = ["INV-202611-AAAAAAAA", "INV-202611-ZZZZZZZZ"]; return () => q.shift(); })() });
  assert.equal(aborted, false);
});

// ------------------------------------------------------------------------------------------------ both code paths use the helper
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
// code only: comments may legitimately MENTION Math.random / `data: dto` / UPDATE while explaining why they are gone
const code = (p) => read(p).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/([^:'"`])\/\/.*$/gm, "$1");
const sqlCode = (p) => read(p).split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
test("wiring: issueForOrder and OrdersService.ensureInvoice both issue through issueInvoiceOnce, and neither calls invoice.create / Math.random", () => {
  const inv = code("./invoices.service.ts");
  const ord = code("../orders/orders.service.ts");
  assert.match(inv, /issueInvoiceOnce\(this\.prisma/);
  assert.match(ord, /issueInvoiceOnce\(tx/);
  assert.doesNotMatch(inv, /invoice\.create\(/);
  assert.doesNotMatch(ord, /tx\.invoice\.create\(/);
  assert.doesNotMatch(code("./invoice-issue.core.ts"), /Math\.random/);
  assert.doesNotMatch(code("./invoice-snapshot.util.ts"), /Math\.random/);
});

test("schema: both unique constraints (orderId, invoiceNumber) are still declared on Invoice", () => {
  const schema = read("../../../prisma/schema.prisma");
  const model = schema.slice(schema.indexOf("model Invoice {"), schema.indexOf("@@map(\"invoices\")", schema.indexOf("model Invoice {")));
  assert.match(model, /orderId\s+String\s+@unique/);
  assert.match(model, /invoiceNumber\s+String\s+@unique/);
});

// ------------------------------------------------------------------------------------------------ audit builders
const inv = { id: "inv1", orderId: "o1", invoiceNumber: "INV-202611-AAAAAAAA" };

test("audit: issue entry carries who / via / number / order / total and no customer data", () => {
  const e = invoiceIssuedAudit({ actorId: "u1", via: "ORDER_CONFIRMATION", invoice: inv, orderNumber: "BK-1001", total: "1865.00" });
  assert.equal(e.module, INVOICE_AUDIT_MODULE);
  assert.equal(e.action, INVOICE_AUDIT_ACTIONS.issue);
  assert.equal(e.entityId, "inv1");
  assert.deepEqual(e.after, { invoiceNumber: inv.invoiceNumber, orderId: "o1", orderNumber: "BK-1001", total: 1865, via: "ORDER_CONFIRMATION" });
  assert.doesNotMatch(JSON.stringify(e), /customer|phone|email|address/i);
  assert.equal(invoiceIssuedAudit({ actorId: null, via: "CUSTOMER_PORTAL", invoice: inv }).actorId, null);
});

test("audit: update shows before/after pdfUrl reduced to origin+path (query strings can carry signatures)", () => {
  const e = invoiceUpdatedAudit({ actorId: "u1", invoice: inv, beforePdfUrl: null, afterPdfUrl: "https://cdn.example.com/a/b.pdf?sig=SECRET#x" });
  assert.equal(e.action, INVOICE_AUDIT_ACTIONS.update);
  assert.equal(e.before.pdfUrl, null);
  assert.equal(e.after.pdfUrl, "https://cdn.example.com/a/b.pdf");
  assert.doesNotMatch(JSON.stringify(e), /SECRET/);
  assert.equal(safeUrlForAudit("javascript:alert(1)"), "[invalid]");
  assert.equal(safeUrlForAudit("not a url"), "[invalid]");
  assert.equal(safeUrlForAudit(""), null);
});

test("audit: export (direct + token), delete-refused and bulk summary entries", () => {
  assert.deepEqual(invoiceExportAudit({ actorId: "u1", invoice: inv, mode: "DIRECT" }).after, { invoiceNumber: inv.invoiceNumber, orderId: "o1", mode: "DIRECT" });
  assert.equal(invoiceExportAudit({ actorId: "u1", invoice: inv, mode: "TOKEN" }).action, "invoice.export");
  const d = invoiceDeleteRefusedAudit({ actorId: "u1", invoice: inv });
  assert.equal(d.action, "invoice.delete_refused");
  assert.equal(d.after.outcome, "REFUSED_PERMANENT_RECORD");
  const b = invoicesBulkGeneratedAudit({ actorId: "u1", requested: 3, created: 1, existing: 1, skipped: 1, failed: 0, createdInvoiceIds: ["a"] });
  assert.equal(b.entityId, "a");
  assert.deepEqual({ ...b.after, createdInvoiceIds: undefined }, { requested: 3, created: 1, existing: 1, skipped: 1, failed: 0, createdInvoiceIds: undefined });
  assert.equal(invoicesBulkGeneratedAudit({ actorId: null, requested: 1, created: 0, existing: 0, skipped: 1, failed: 0, createdInvoiceIds: [] }).entityId, null);
});

// ------------------------------------------------------------------------------------------------ RBAC
const KEYS = ["invoices.view", "invoices.manage", "invoices.export", "invoices.print", "invoices.delete"];

test("rbac: the five invoice permissions are in the catalog (module Invoices) with unique keys", () => {
  const keys = PERMISSION_CATALOG.map((p) => p.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const k of KEYS) {
    const p = PERMISSION_CATALOG.find((x) => x.key === k);
    assert.ok(p, k);
    assert.equal(p.module, "Invoices");
    assert.equal(p.resource, "invoices");
    assert.equal(`${p.resource}.${p.action}`, k);
  }
});

test("rbac: Admin default has all five; Staff gets view / export / print only (what orders.view + orders.print already allowed)", () => {
  for (const k of KEYS) assert.ok(DEFAULT_ROLE_PERMISSIONS.admin.includes(k), k);
  assert.deepEqual(DEFAULT_ROLE_PERMISSIONS.staff.filter((k) => k.startsWith("invoices.")).sort(), ["invoices.export", "invoices.print", "invoices.view"]);
});

test("rbac: every admin invoice route declares a dedicated invoices.* permission; no admin route still rides on orders.*", () => {
  const src = read("./invoices.controller.ts");
  const routes = [...src.matchAll(/@RequirePermissions\('([^']+)'\)\s*\n\s*@(Get|Post|Patch|Delete)\(([^)]*)\)/g)].map((m) => `${m[2]} ${m[3]} -> ${m[1]}`);
  assert.deepEqual(routes.sort(), [
    "Delete ':id' -> invoices.delete",
    "Get ':id' -> invoices.view",
    "Get ':id/pdf' -> invoices.export",
    "Get ':id/pdf-token' -> invoices.export",
    "Get 'eligible-orders' -> invoices.view",
    "Get  -> invoices.view",
    "Patch ':id' -> invoices.manage",
    "Post 'generate' -> invoices.manage",
    "Post  -> invoices.manage",
  ].sort());
  assert.doesNotMatch(src, /RequirePermissions\('orders\./);
  // customer routes stay customer-scoped (ownership check in the service), not permission-gated
  assert.equal((src.match(/@Roles\(Role\.CUSTOMER\)/g) ?? []).length, 3);
});

test("rbac: bulk invoice print needs invoices.print on top of orders.print, and issuing on print needs invoices.manage", () => {
  const ctl = read("../print/print.controller.ts");
  assert.match(ctl, /invoices\.print/);
  assert.match(ctl, /invoices\.manage/);
  assert.match(ctl, /documentType !== 'INVOICE'/);
  const svc = read("../print/print.service.ts");
  assert.match(svc, /canIssueInvoices/);
});

test("rbac: the migration is additive (INSERT only), idempotent, and mirrors the old keys onto the new ones", () => {
  const sql = sqlCode("../../../prisma/migrations/20270116010000_invoice_permissions/migration.sql");
  // statements only (descriptions legitimately contain the word "delete")
  assert.doesNotMatch(sql, /^\s*(DROP|ALTER|DELETE|TRUNCATE|UPDATE|CREATE)\b/m);
  for (const k of KEYS) assert.match(sql, new RegExp(`'${k.replace(".", "\\.")}'`));
  // idempotent: every INSERT statement ends in ON CONFLICT DO NOTHING (1 permission insert + 3 role-grant inserts)
  assert.equal((sql.match(/^INSERT INTO/gm) ?? []).length, 4);
  assert.equal((sql.match(/ON CONFLICT \([^)]*\) DO NOTHING;/g) ?? []).length, 4);
  assert.match(sql, /'orders\.update' THEN 'invoices\.manage'/);
  assert.match(sql, /'orders\.print' THEN 'invoices\.print'/);
  assert.match(sql, /'invoices\.view', 'invoices\.export'/);
  assert.match(sql, /IN \('super-admin', 'admin'\)/);
  // the catalog descriptions and the migration descriptions are the same text
  for (const k of KEYS) {
    const d = PERMISSION_CATALOG.find((p) => p.key === k).description.replace(/'/g, "''");
    assert.ok(sql.includes(d), `migration description of ${k} matches the catalog`);
  }
});

// ------------------------------------------------------------------------------------------------ immutability / integrity
test("integrity: update writes ONLY pdfUrl (never `data: dto`), delete stays a permanent-record refusal, no snapshot/number write exists", () => {
  const svc = code("./invoices.service.ts");
  assert.doesNotMatch(svc, /data: dto\b/);
  assert.match(svc, /data: \{ \.\.\.\(dto\.pdfUrl !== undefined \? \{ pdfUrl: dto\.pdfUrl \} : \{\}\) \}/);
  assert.match(svc, /Issued invoices cannot be deleted/);
  assert.doesNotMatch(svc, /invoice\.delete\(/);
  assert.doesNotMatch(svc, /invoice\.update\(\{[^}]*(snapshot|invoiceNumber)/s);
  const dto = code("./dto/update-invoices.dto.ts");
  assert.doesNotMatch(dto, /snapshot|invoiceNumber|orderId/);
});
