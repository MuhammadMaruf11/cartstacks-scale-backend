// Run with: npm run test:invoice-send
// 12CE - source-level wiring checks for the parts that need Nest / Prisma to execute (the rules themselves are covered by
// invoice-send.core.test.mjs): every route is role + permission gated, the permission model and migration, the one delivery channel,
// the one invoice renderer, the one issuing path, and the registration.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PERMISSION_CATALOG, DEFAULT_ROLE_PERMISSIONS } from "../../rbac/permission-catalog.ts";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
// source with comments removed, so a rule is checked against CODE (a comment may name what the code deliberately avoids)
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const controller = read("./invoice-send.controller.ts");
const service = read("./invoice-send.service.ts");
const core = read("./invoice-send.core.ts");
const dto = read("./dto/invoice-send.dto.ts");
const moduleSrc = read("./invoice-send.module.ts");
const app = read("../../../app.module.ts");
const schema = read("../../../../prisma/schema.prisma");
const migration = read("../../../../prisma/migrations/20270118010000_invoice_send_deliveries/migration.sql");
const emailService = read("../../email/email.service.ts");
const audit = read("../invoice-audit.util.ts");
const exportService = read("../export/invoice-export.service.ts");
const exportModule = read("../export/invoice-export.module.ts");

// ------------------------------------------------------------------------------------------------ authorization
test("controller: every route is role-gated and permission-gated (backend authorization, whatever the UI shows)", () => {
  const routes = [...controller.matchAll(/@(Get|Post)\('([^']*)'\)/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(routes.sort(), ["Get batches/:batchId", "Get batches/:batchId/report", "Get deliveries", "Get status", "Post check", "Post send"].sort());
  assert.equal((controller.match(/@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN, Role\.STAFF\)/g) || []).length, routes.length);
  assert.equal((controller.match(/@RequirePermissions\(/g) || []).length, routes.length);
  assert.match(controller, /@Controller\('invoice-send'\)/);
  assert.ok(!/@Public\(\)/.test(controller), "no public route");
});

test("controller: sending, dry run, status, batch reads and the report need invoices.send; only the masked list badges need invoices.view", () => {
  const block = (name) => {
    const i = controller.indexOf(name);
    return controller.slice(Math.max(0, i - 260), i);
  };
  for (const fn of ["status()", "check(@Body()", "send(@Body()", "batch(@Param", "async report("]) assert.match(block(fn), /@RequirePermissions\('invoices\.send'\)/, fn);
  assert.match(block("deliveries(@Query"), /@RequirePermissions\('invoices\.view'\)/);
  assert.equal((controller.match(/@RequirePermissions\('invoices\.send'\)/g) || []).length, 5);
  assert.equal((controller.match(/@RequirePermissions\('invoices\.view'\)/g) || []).length, 1);
});

test("core: the full permission set is derived from the request and checked inside the core (not only by the controller)", () => {
  assert.match(core, /async function authorize\(/);
  assert.match(core, /\['invoices\.send', req\.source === 'ORDERS' \? 'orders\.view' : 'invoices\.view'\]/);
  assert.match(core, /await authorize\(req, deps\)/);
  assert.equal((core.match(/await authorize\(req, deps\)/g) || []).length, 2, "check and send both authorize first");
  assert.match(core, /hasPermission\('invoices\.manage'\)/, "issuing a missing invoice needs invoices.manage");
  assert.match(service, /userHasAnyPermission\(actorId, \[key\]\)/);
});

test("permission catalog: invoices.send exists; Admin gets it by default, Staff does not (customer data leaves the system)", () => {
  const p = PERMISSION_CATALOG.find((x) => x.key === "invoices.send");
  assert.ok(p, "invoices.send is in the catalog");
  assert.equal(p.module, "Invoices");
  assert.equal(p.action, "send");
  assert.ok(DEFAULT_ROLE_PERMISSIONS.admin.includes("invoices.send"));
  assert.ok(!DEFAULT_ROLE_PERMISSIONS.staff.includes("invoices.send"));
  assert.equal(DEFAULT_ROLE_PERMISSIONS["super-admin"], "*");
  // the other invoice permissions are untouched
  for (const k of ["invoices.view", "invoices.manage", "invoices.export", "invoices.print", "invoices.delete"]) assert.ok(PERMISSION_CATALOG.some((x) => x.key === k), k);
  assert.equal(new Set(PERMISSION_CATALOG.map((x) => x.key)).size, PERMISSION_CATALOG.length, "no duplicate keys");
});

test("migration: additive only; the permission is granted to super-admin and admin, never staff", () => {
  const code = migration.replace(/--.*$/gm, "");
  assert.match(code, /CREATE TABLE "invoice_deliveries"/);
  assert.ok(!/\b(DROP|ALTER|TRUNCATE|DELETE)\b/i.test(code), "nothing existing is altered or removed");
  assert.match(code, /CREATE UNIQUE INDEX "invoice_deliveries_dedupeKey_key"/);
  assert.match(code, /'invoices\.send', 'Invoices', 'invoices', 'send'/);
  assert.match(code, /ON CONFLICT \("key"\) DO NOTHING/);
  assert.match(code, /r\."slug" IN \('super-admin', 'admin'\)/);
  assert.ok(!/'staff'/.test(code));
  assert.ok(!/FOREIGN KEY|REFERENCES/i.test(code), "history survives the order / user being deleted");
});

test("schema: the model matches the migration (columns, unique key, indexes, table name)", () => {
  const m = schema.slice(schema.indexOf("model InvoiceDelivery {"));
  const body = m.slice(0, m.indexOf("\n}\n"));
  assert.match(body, /dedupeKey\s+String\?\s+@unique/);
  assert.match(body, /@@map\("invoice_deliveries"\)/);
  for (const col of ["batchId", "invoiceId", "orderId", "invoiceNumber", "orderNumber", "channel", "recipient", "status", "attempts", "providerMessageId", "errorCode", "errorMessage", "requestedById", "requestId", "createdAt", "updatedAt", "lastAttemptAt", "sentAt"]) {
    assert.match(body, new RegExp(`\\b${col}\\b`), col);
    assert.match(migration, new RegExp(`"${col}"`), `migration has ${col}`);
  }
  assert.ok(!/@relation/.test(body), "plain columns, no foreign keys");
  assert.match(schema, /model Invoice \{[^}]*@@map\("invoices"\)/s, "the Invoice model is untouched");
});

// ------------------------------------------------------------------------------------------------ one channel, one renderer, one issuing path
test("delivery: mail goes through the existing EmailService only (no second transport, no direct nodemailer)", () => {
  assert.match(service, /this\.email\.send\(/);
  assert.match(service, /this\.email\.verifyConnection\(\)/);
  assert.match(service, /this\.email\.isConfigured\(\)/);
  assert.ok(!/nodemailer|createTransport/.test(code(service) + code(core)), "no own transport");
  assert.match(emailService, /attachments\?: Array<\{ filename: string; content: Buffer; contentType\?: string \}>/);
  assert.match(emailService, /\.\.\.\(params\.attachments\?\.length \? \{ attachments: params\.attachments \} : \{\}\)/);
});

test("delivery: SMTP outcomes are classified with the shared classifier; an accepted message is the ONLY success", () => {
  assert.match(service, /classifySmtpError\(err, 'smtp', secrets\)/);
  assert.match(core, /if \(mail\.outcome === 'ACCEPTED'\)/);
  // a SENT status is written in exactly one place
  assert.equal((core.match(/status: 'SENT'/g) || []).length, 1);
  assert.match(core, /mail = \{ outcome: 'UNKNOWN', code: 'ADAPTER_ERROR'/, "a throwing adapter is UNKNOWN, never success");
});

test("rendering: the invoice PDF is drawn by the ONE InvoiceDocumentService (same bytes as download / print)", () => {
  assert.match(service, /this\.documents\.renderOne\(record, resolveTemplate\('INVOICE', \{\}\)\)/);
  assert.ok(!/renderInvoicePdf|renderInvoicesPdf|renderMarketplaceSummaryPdf|pdfkit/.test(code(service) + code(core)));
});

test("issuing: a missing invoice is issued through the idempotent issueForOrderDetailed, never an insert of its own", () => {
  assert.match(service, /issueForOrderDetailed\(orderId, \{ actorId, via: 'SEND' \}\)/);
  assert.ok(!/invoice\.create\(|invoice\.createMany\(/.test(code(service)));
  assert.match(audit, /\| 'SEND'/);
});

test("eligibility: the same classifier as the export / print / generate rules decides what may be sent", () => {
  assert.match(core, /import \{[^}]*classifyCandidates[^}]*\} from '\.\.\/export\/invoice-export\.core'/s);
  assert.match(core, /classifyCandidates\(sel\.ids, found, \{ canIssue, mayIssue: true \}\)/);
  assert.match(service, /deletedAt: o\.deletedAt, offloadedAt: o\.offloadedAt/);
  assert.match(service, /deletedAt: r\.order\?\.deletedAt/);
});

test("selection: 'all matching' is resolved by the export service's filter resolver (same filters as the lists)", () => {
  assert.match(service, /this\.selection\.findIdsByFilter\(source, filter, cap\)/);
  assert.match(exportService, /\n  async findIdsByFilter\(source: ExportSource/);
  assert.match(exportModule, /exports: \[InvoiceExportService\]/);
  assert.match(dto, /InvoiceExportFilterDto/);
});

// ------------------------------------------------------------------------------------------------ idempotency + privacy
test("idempotency: the database unique key decides; a P2002 on insert hands the row to the winner", () => {
  assert.match(service, /code === 'P2002' && row\.dedupeKey/);
  assert.match(service, /where: \{ id: row\.id, status: row\.status, updatedAt: row\.updatedAt \}/);
  assert.match(core, /export const sendKey =/);
  assert.match(core, /export const resendKey =/);
});

test("privacy: audit rows and logs carry no address; reports and results carry masked addresses", () => {
  const auditBlock = core.slice(core.indexOf("async function auditAttempt"), core.indexOf("// ---", core.indexOf("async function auditAttempt")));
  assert.ok(!/recipient|email/i.test(auditBlock.replace(/channel: 'EMAIL'/, "")), "audit entry has no address");
  assert.match(core, /recipient: masked/);
  assert.match(core, /maskEmail\(d\.recipient\)/);
  const logs = service.match(/this\.logger\.(log|warn|error)\([^;]*;/gs) || [];
  assert.ok(logs.every((l) => !/customerEmail|recipient|\.to\b/.test(l)), "no logger line names an address");
});

test("dto: the filters are whitelisted, ids are capped, requestId / batchId are shaped", () => {
  assert.match(dto, /ArrayMaxSize\(SEND_MAX_RECORDS/);
  assert.match(dto, /@IsIn\(EXPORT_SOURCES/);
  assert.match(dto, /@IsIn\(SEND_INTENTS/);
  assert.match(dto, /@Matches\(\/\^\[A-Za-z0-9_-\]\{8,64\}\$\//);
  assert.match(dto, /@IsOptional\(\) @IsBoolean\(\) resend\?: boolean/);
});

test("registration: the module is wired into the application and the test script exists", () => {
  assert.match(app, /InvoiceSendModule/);
  assert.match(moduleSrc, /imports: \[InvoicesModule, InvoiceExportModule, RbacModule, EmailModule\]/);
  assert.match(read("../../../../package.json"), /"test:invoice-send"/);
});

test("audit: the new actions are declared next to the other invoice actions", () => {
  assert.match(audit, /send: 'invoice\.send'/);
  assert.match(audit, /bulkSend: 'invoice\.bulk_send'/);
  assert.match(core, /action: 'invoice\.send'/);
  assert.match(core, /action: 'invoice\.bulk_send'/);
});
