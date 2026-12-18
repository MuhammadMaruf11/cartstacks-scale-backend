// Run with: npm run test:invoice-12cf
// 12CF-Final: (1) seller identity frozen at issuance, (2) offloaded-order rules for issued invoices, (3) streaming logo download limit,
// (4) redaction of error text. Plain Node, no database / network / PDFKit.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildInvoiceSnapshot, freezeSellerIdentity } from "./invoice-snapshot.core.ts";
import { buildInvoiceView } from "./invoice-view.util.ts";
import { resolveInvoiceBusiness } from "./invoice-business.util.ts";
import { loadInvoiceBusiness } from "./invoice-business-loader.ts";
import { classifyCandidates } from "./export/invoice-export.core.ts";
import { classifyPrintable } from "../print/print-rules.util.ts";
import { classifyGeneration } from "./invoice-generate.util.ts";
import { frozenInvoiceIds, markFrozen, OFFLOADED_NO_SNAPSHOT_REASON } from "./invoice-frozen.util.ts";
import { readBodyLimited, loadLogo, clearLogoCache, LogoTooLargeError } from "./invoice-logo.util.ts";
import { redactErrorText, sanitizeErrorCode } from "./send/invoice-send.redact.ts";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

// ------------------------------------------------------------------------------------------------ fixtures
const order = (over = {}) => ({
  id: "o1", orderNumber: "BK-1001", status: "CONFIRMED", customerName: "Rahim", customerPhone: "01712345678", customerEmail: "rahim@example.com",
  shippingAddress: "Dhaka", subtotal: "2000.00", discountAmount: "0.00", deliveryCharge: "60.00", platformFee: "0.00", total: "2060.00",
  items: [{ productNameSnapshot: "Helmet", skuSnapshot: "H1", variationLabelSnapshot: null, unitPrice: "1000.00", quantity: 2, lineTotal: "2000.00" }], payments: [], ...over,
});
const settingsA = { businessName: "Bikubuy A", legalName: "Bikubuy A Trading Ltd", address: "House 1, Gulshan\nDhaka", phone: "01700000001", email: "a@bikubuy.test", website: "a.bikubuy.test", bin: "BIN-A-111", tin: "TIN-A-222", footerNote: "Thanks from A", logoUrl: "https://res.cloudinary.com/demo/image/upload/logo-a.png" };
const settingsB = { businessName: "Bikubuy B", legalName: "Completely Different Ltd", address: "Road 9, Uttara", phone: "01800000002", email: "b@bikubuy.test", website: "b.bikubuy.test", bin: "BIN-B-999", tin: "TIN-B-888", footerNote: "Thanks from B", logoUrl: "https://res.cloudinary.com/demo/image/upload/logo-b.png" };
const ENV = { name: "Bikubuy", addressLines: [], phone: null, email: null, nameIsSet: false };
const business = (settings) => resolveInvoiceBusiness({ stored: settings, basic: null, env: ENV });
const siteDb = (settings) => ({ siteSetting: { findMany: async () => [{ key: "invoice_business", value: settings }] } });
const issue = (settings, over = {}) => ({ id: "inv1", orderId: "o1", invoiceNumber: "INV-202611-AAAA1111", createdAt: new Date("2026-11-24T10:30:00Z"), snapshot: buildInvoiceSnapshot(order(over), business(settings)), order: order(over) });

// ------------------------------------------------------------------------------------------------ 1. frozen seller identity
test("seller: issuance freezes name, legal name, logo reference, address, phone, email, website, registrations and footer", () => {
  const snap = issue(settingsA).snapshot;
  assert.ok(snap.seller);
  assert.equal(snap.seller.name, "Bikubuy A");
  assert.equal(snap.seller.legalName, "Bikubuy A Trading Ltd");
  assert.equal(snap.seller.logoUrl, settingsA.logoUrl);
  assert.deepEqual(snap.seller.addressLines, ["House 1, Gulshan", "Dhaka"]);
  assert.equal(snap.seller.phone, "01700000001");
  assert.equal(snap.seller.email, "a@bikubuy.test");
  assert.ok(snap.seller.website.includes("a.bikubuy.test"));
  assert.deepEqual(snap.seller.registrations.map((r) => r.value).sort(), ["BIN-A-111", "TIN-A-222"]);
  assert.equal(snap.seller.footerNote, "Thanks from A");
});

test("seller: editing the business settings AFTER issuance never changes the issued invoice (view, preview, PDF, print all read the view)", () => {
  const invoiceA = issue(settingsA); // issued while the settings said A
  const liveNow = business(settingsB); // the admin then edits the settings to B
  const v = buildInvoiceView(invoiceA, liveNow);
  assert.equal(v.sellerSource, "SNAPSHOT");
  assert.equal(v.seller.name, "Bikubuy A");
  assert.equal(v.seller.legalName, "Bikubuy A Trading Ltd");
  assert.equal(v.seller.logoUrl, settingsA.logoUrl);
  assert.deepEqual(v.seller.addressLines, ["House 1, Gulshan", "Dhaka"]);
  assert.equal(v.seller.phone, "01700000001");
  assert.deepEqual(v.seller.registrations.map((r) => r.value).sort(), ["BIN-A-111", "TIN-A-222"]);
  assert.equal(v.seller.footerNote, "Thanks from A");
  // a NEW invoice issued after the edit carries B
  const invoiceB = issue(settingsB);
  assert.equal(buildInvoiceView(invoiceB, liveNow).seller.name, "Bikubuy B");
  // and the old one is still A when viewed again later
  assert.equal(buildInvoiceView(invoiceA, business(settingsB)).seller.name, "Bikubuy A");
});

test("seller: the snapshot is plain data - mutating the settings object afterwards cannot reach it, and it survives a JSON round trip", () => {
  const b = business(settingsA);
  const snap = buildInvoiceSnapshot(order(), b);
  b.name = "HACKED";
  b.addressLines.push("injected");
  b.registrations[0].value = "CHANGED";
  const stored = JSON.parse(JSON.stringify(snap)); // what Postgres JSON keeps
  assert.equal(stored.seller.name, "Bikubuy A");
  assert.ok(!stored.seller.addressLines.includes("injected"));
  assert.ok(stored.seller.registrations.every((r) => r.value !== "CHANGED"));
  assert.equal(buildInvoiceView({ ...issue(settingsA), snapshot: stored }, business(settingsB)).seller.name, "Bikubuy A");
});

test("seller: legacy invoices (no seller in the snapshot) keep working with the CURRENT settings, and are flagged LIVE_LEGACY", () => {
  const legacy = { ...issue(settingsA), snapshot: (({ seller, ...rest }) => rest)(issue(settingsA).snapshot) };
  assert.equal(legacy.snapshot.seller, undefined);
  const v = buildInvoiceView(legacy, business(settingsB));
  assert.equal(v.sellerSource, "LIVE_LEGACY");
  assert.equal(v.seller.name, "Bikubuy B", "documented fallback: the live business identity");
  // an invoice with no snapshot at all behaves the same
  const none = { ...issue(settingsA), snapshot: null };
  assert.equal(buildInvoiceView(none, business(settingsB)).sellerSource, "LIVE_LEGACY");
  assert.equal(buildInvoiceView(none, null).seller, null, "no live identity either: still renders (no seller block), never throws");
});

test("seller: a frozen identity wins even when a different live seller is passed in; money / items are untouched", () => {
  const inv = issue(settingsA);
  const v1 = buildInvoiceView(inv, business(settingsA));
  const v2 = buildInvoiceView(inv, business(settingsB));
  assert.deepEqual(v1.totals, v2.totals);
  assert.deepEqual(v1.items, v2.items);
  assert.deepEqual(v1.seller, v2.seller);
});

test("seller: freezeSellerIdentity refuses an empty identity (no seller key is written rather than a blank one)", () => {
  assert.equal(freezeSellerIdentity(null), null);
  assert.equal(freezeSellerIdentity({ name: "  " }), null);
  assert.equal("seller" in buildInvoiceSnapshot(order()), false, "no business given => legacy-shaped snapshot");
});

test("seller: the loader reads the CURRENT settings at issue time and never throws", async () => {
  assert.equal((await loadInvoiceBusiness(siteDb(settingsA), ENV)).name, "Bikubuy A");
  assert.equal((await loadInvoiceBusiness(siteDb(settingsB), ENV)).name, "Bikubuy B");
  const broken = { siteSetting: { findMany: async () => { throw new Error("db down"); } } };
  const warns = [];
  const fb = await loadInvoiceBusiness(broken, { ...ENV, name: "Env Name" }, { nameIsSet: true, warn: (m) => warns.push(m) });
  assert.equal(fb.name, "Env Name");
  assert.equal(warns.length, 1);
  assert.equal((await loadInvoiceBusiness({}, ENV)).name, "Bikubuy");
});

test("seller: BOTH issuance paths freeze the identity, and every render path reads the invoice's own seller / logo", () => {
  const svc = read("./invoices.service.ts");
  const orders = read("../orders/orders.service.ts");
  assert.match(svc, /buildInvoiceSnapshot\(order as any, await this\.resolveBusiness\(\)\)/);
  assert.match(orders, /buildInvoiceSnapshot\(order as any, await loadInvoiceBusiness\(tx, getSeller\(\)\)\)/);
  assert.match(svc, /return loadInvoiceBusiness\(this\.prisma, this\.seller/);
  // preview (findOneWithView), single PDF and batch all go through toView(); the logo comes from the view's own seller
  assert.match(svc, /view: this\.toView\(record, await this\.resolveBusiness\(\)\)/);
  assert.match(svc, /renderInvoicePdf\(view, \{ logo: logoFor\(view\) \}\)/);
  assert.match(svc, /renderInvoicesPdf\(views, \{ logoFor \}\)/);
  const pdf = read("./invoice-pdf.util.ts");
  assert.match(pdf, /logo: options\.logoFor \? options\.logoFor\(v\) : options\.logo/);
  assert.ok(!/loadLogo\(business\.logoUrl\)\s*;\s*\n\s*return renderInvoicePdf/.test(svc), "the single PDF no longer uses the live logo");
});

test("seller: no migration is needed (the snapshot is an existing JSON column) and no migration was added for it", () => {
  assert.match(read("../../../prisma/schema.prisma"), /snapshot\s+Json\?/);
  const dirs = read("../../../prisma/migration-checksums.json");
  assert.ok(!/seller_snapshot/i.test(dirs));
});

// ------------------------------------------------------------------------------------------------ 2. offloaded orders
const cand = (over = {}) => ({ id: "c", orderId: "c", orderNumber: "BK-1", status: "CONFIRMED", deletedAt: null, offloadedAt: null, invoiceId: "inv-c", invoiceNumber: "INV-c", ...over });
const OFF = new Date("2026-11-01");

test("offloaded (export / send eligibility): live ok; deleted refused; offloaded WITH a frozen invoice ok; offloaded without invoice or with a snapshot-less invoice refused with a reason", () => {
  const found = [
    cand({ id: "live" }),
    cand({ id: "deleted", deletedAt: OFF }),
    cand({ id: "offFrozen", offloadedAt: OFF, invoiceFrozen: true }),
    cand({ id: "offUnchecked", offloadedAt: OFF }), // not checked = treated as frozen
    cand({ id: "offLegacy", offloadedAt: OFF, invoiceFrozen: false }),
    cand({ id: "offNoInvoice", offloadedAt: OFF, invoiceId: null, invoiceNumber: null }),
    cand({ id: "deletedAndOff", deletedAt: OFF, offloadedAt: OFF, invoiceFrozen: true }),
  ];
  const ids = found.map((f) => f.id).concat("ghost");
  const r = classifyCandidates(ids, found, { canIssue: true, mayIssue: true });
  assert.deepEqual(r.ready.map((c) => c.id), ["live", "offFrozen", "offUnchecked"]);
  const code = Object.fromEntries(r.problems.map((p) => [p.id, p]));
  assert.equal(code.deleted.code, "ORDER_DELETED");
  assert.equal(code.deletedAndOff.code, "ORDER_DELETED", "deleted and offloaded stay DISTINCT: deleted wins and is never bypassed");
  assert.equal(code.offLegacy.code, "ORDER_OFFLOADED");
  assert.equal(code.offLegacy.reason, OFFLOADED_NO_SNAPSHOT_REASON);
  assert.equal(code.offNoInvoice.code, "ORDER_OFFLOADED");
  assert.match(code.offNoInvoice.reason, /has no invoice/);
  assert.equal(code.ghost.code, "NOT_FOUND");
  // every requested id accounted for exactly once
  assert.equal(r.ready.length + r.willIssue.length + r.problems.length, ids.length);
});

test("offloaded (print rules): an issued invoice stays printable; every other document and issuing still need the live order", () => {
  assert.deepEqual(classifyPrintable("INVOICE", { status: "COMPLETED", offloadedAt: OFF, hasInvoice: true }), { ok: true });
  assert.deepEqual(classifyPrintable("INVOICE", { status: "COMPLETED", offloadedAt: OFF, hasInvoice: true, invoiceFrozen: true }), { ok: true });
  assert.equal(classifyPrintable("INVOICE", { status: "COMPLETED", offloadedAt: OFF, hasInvoice: true, invoiceFrozen: false }).ok, false);
  assert.equal(classifyPrintable("INVOICE", { status: "COMPLETED", offloadedAt: OFF, hasInvoice: false }).ok, false, "no invoice => cannot be issued while offloaded");
  assert.equal(classifyPrintable("SHIPPING_LABEL", { status: "SHIPPED", offloadedAt: OFF, hasInvoice: true }).ok, false);
  assert.equal(classifyPrintable("PICKING_LIST", { status: "CONFIRMED", offloadedAt: OFF, hasInvoice: true }).ok, false);
  // deleted is always refused, offloaded or not
  assert.equal(classifyPrintable("INVOICE", { status: "COMPLETED", deletedAt: OFF, hasInvoice: true }).ok, false);
  assert.equal(classifyPrintable("INVOICE", { status: "COMPLETED", deletedAt: OFF, offloadedAt: OFF, hasInvoice: true }).reason, "Order is deleted");
  // live unchanged
  assert.deepEqual(classifyPrintable("INVOICE", { status: "CONFIRMED", hasInvoice: false }), { ok: true });
});

test("offloaded (generate): an order that already has an invoice is EXISTS (never re-issued, never a confusing skip); one without is skipped", () => {
  assert.equal(classifyGeneration({ id: "a", orderNumber: "A", status: "COMPLETED", deletedAt: null, offloadedAt: OFF, hasInvoice: true }).outcome, "EXISTS");
  assert.equal(classifyGeneration({ id: "b", orderNumber: "B", status: "COMPLETED", deletedAt: null, offloadedAt: OFF, hasInvoice: false }).outcome, "SKIP");
  assert.equal(classifyGeneration({ id: "c", orderNumber: "C", status: "COMPLETED", deletedAt: OFF, offloadedAt: null, hasInvoice: true }).outcome, "SKIP");
});

test("offloaded: the frozen check reads the snapshot only for offloaded orders that have an invoice", async () => {
  const calls = [];
  const prisma = { invoice: { findMany: async (a) => { calls.push(a.where.id.in); return [{ id: "i1", snapshot: { version: 1 } }, { id: "i2", snapshot: null }, { id: "i3", snapshot: { version: 2 } }].filter((r) => a.where.id.in.includes(r.id)); } } };
  const cs = [cand({ id: "x1", invoiceId: "i1", offloadedAt: OFF }), cand({ id: "x2", invoiceId: "i2", offloadedAt: OFF }), cand({ id: "x3", invoiceId: "i3", offloadedAt: OFF }), cand({ id: "live", invoiceId: "i9" }), cand({ id: "none", invoiceId: null, offloadedAt: OFF })];
  await markFrozen(prisma, cs);
  assert.deepEqual(cs.map((c) => c.invoiceFrozen), [true, false, false, undefined, undefined]);
  assert.deepEqual(calls, [["i1", "i2", "i3"]], "one query, only the offloaded invoices");
  const none = await markFrozen({ invoice: { findMany: async () => { throw new Error("must not be called"); } } }, [cand()]);
  assert.equal(none.length, 1);
  assert.equal((await frozenInvoiceIds(prisma, ["i1"])).has("i1"), true);
});

test("offloaded: preview / PDF / bulk render of a frozen invoice is not blocked; a snapshot-less one is refused with a clear message", () => {
  const svc = read("./invoices.service.ts");
  assert.match(svc, /if \(!hasSnapshot && invoice\?\.order\?\.offloadedAt\) \{\s*throw new ConflictException\(OFFLOADED_NO_SNAPSHOT_MESSAGE\)/);
  assert.ok(!/offloadedAt/.test(svc.slice(svc.indexOf("async findOne(id: string)"), svc.indexOf("async findRecordsByIds"))), "findOne has no offload block: an issued invoice stays reachable");
  // the real view of a frozen invoice whose order has been offloaded (items gone from the live order) still shows the frozen items
  const frozen = { ...issue(settingsA), order: order({ offloadedAt: OFF, items: [] }) };
  const v = buildInvoiceView(frozen, business(settingsA));
  assert.equal(v.items.length, 1);
  assert.equal(v.items[0].name, "Helmet");
  assert.equal(v.totals.totalCents, 206000);
  // the legacy one has nothing to draw from
  const legacy = { ...issue(settingsA), snapshot: null, order: order({ offloadedAt: OFF, items: [] }) };
  assert.equal(buildInvoiceView(legacy, business(settingsA)).items.length, 0);
});

test("offloaded: the list and bulk selection do not hide issued invoices, and export / send / print all use the one rule", () => {
  const q = read("./invoice-query.util.ts");
  const listWhere = q.slice(q.indexOf("export function buildInvoiceWhere"), q.indexOf("/** Where for the \"generate invoices\" picker"));
  assert.ok(!/offloadedAt/.test(listWhere), "Invoice Management lists offloaded orders' invoices too");
  assert.match(read("./export/invoice-export.service.ts"), /markFrozen\(this\.prisma, out\)/);
  assert.match(read("./send/invoice-send.service.ts"), /markFrozen\(this\.prisma, out\)/);
  assert.match(read("../print/print.service.ts"), /markFrozen\(this\.prisma, offloaded\)/);
  assert.match(read("./send/invoice-send.core.ts"), /classifyCandidates\(sel\.ids, found, \{ canIssue, mayIssue: true \}\)/);
});

// ------------------------------------------------------------------------------------------------ 3. logo streaming
const PNG = (() => {
  const b = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write("IHDR", 12); b.writeUInt32BE(120, 16); b.writeUInt32BE(60, 20);
  return b;
})();
const MB = 1024 * 1024;
/** A response whose body is produced chunk by chunk; `pulled` counts how many bytes the reader actually asked for. */
function streamed({ total, chunk = 64 * 1024, headers = {}, ok = true, head = PNG }) {
  const state = { pulled: 0, cancelled: false };
  let sent = 0;
  const body = new ReadableStream({
    pull(c) {
      if (sent >= total) return c.close();
      const n = Math.min(chunk, total - sent);
      const buf = Buffer.alloc(n);
      if (sent === 0) head.copy(buf, 0, 0, Math.min(head.length, n));
      sent += n; state.pulled += n;
      c.enqueue(new Uint8Array(buf));
    },
    cancel() { state.cancelled = true; },
  });
  return { state, res: { ok, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, body } };
}
const ENVOK = { INVOICE_LOGO_ALLOWED_HOSTS: "cdn.example.test" };
const URLOK = "https://cdn.example.test/logo.png";

test("logo: a normal valid image is loaded", async () => {
  clearLogoCache();
  const { res } = streamed({ total: PNG.length, headers: { "content-length": String(PNG.length) } });
  const logo = await loadLogo(URLOK, ENVOK, 600, async () => res);
  assert.ok(logo);
  assert.deepEqual([logo.width, logo.height], [120, 60]);
  assert.equal(logo.buffer.length, PNG.length);
});

test("logo: a valid image with NO Content-Length is loaded (the real byte count decides)", async () => {
  clearLogoCache();
  const { res } = streamed({ total: PNG.length });
  assert.ok(await loadLogo(URLOK, ENVOK, 600, async () => res));
});

test("logo: an oversized body with NO Content-Length stops downloading at the cap - the rest is never read", async () => {
  clearLogoCache();
  const { res, state } = streamed({ total: 50 * MB });
  assert.equal(await loadLogo(URLOK, ENVOK, 600, async () => res), null);
  assert.ok(state.pulled <= 2 * MB + 256 * 1024, `pulled ${state.pulled} bytes of 50 MB`);
  assert.equal(state.cancelled, true, "the stream was cancelled");
});

test("logo: a MISLEADING Content-Length (claims small, body is huge) cannot get past the cap", async () => {
  clearLogoCache();
  const { res, state } = streamed({ total: 20 * MB, headers: { "content-length": "1000" } });
  assert.equal(await loadLogo(URLOK, ENVOK, 600, async () => res), null);
  assert.ok(state.pulled <= 2 * MB + 256 * 1024);
  assert.equal(state.cancelled, true);
});

test("logo: a declared Content-Length above the cap is refused before any body byte is read", async () => {
  const { res, state } = streamed({ total: 10 * MB, headers: { "content-length": String(10 * MB) } });
  await assert.rejects(readBodyLimited(res, 2 * MB), LogoTooLargeError);
  assert.equal(state.pulled, 0);
  assert.equal(state.cancelled, true);
});

test("logo: exactly the cap is accepted, one byte more is refused; junk Content-Length values are ignored", async () => {
  const exact = streamed({ total: 2 * MB, headers: { "content-length": "not-a-number" } });
  assert.equal((await readBodyLimited(exact.res, 2 * MB)).length, 2 * MB);
  const over = streamed({ total: 2 * MB + 1, chunk: 4096 });
  await assert.rejects(readBodyLimited(over.res, 2 * MB), LogoTooLargeError);
  const zero = streamed({ total: 3 * MB, headers: { "content-length": "0" } });
  await assert.rejects(readBodyLimited(zero.res, 2 * MB), LogoTooLargeError);
});

test("logo: not an image / failed status / network error / timeout all give null (an invoice never fails because of its logo)", async () => {
  clearLogoCache();
  assert.equal(await loadLogo(URLOK, ENVOK, 600, async () => streamed({ total: 500, head: Buffer.from("<html>not an image</html>") }).res), null);
  clearLogoCache();
  assert.equal(await loadLogo(URLOK, ENVOK, 600, async () => streamed({ total: PNG.length, ok: false }).res), null);
  clearLogoCache();
  assert.equal(await loadLogo(URLOK, ENVOK, 600, async () => { throw new Error("ECONNRESET"); }), null);
  clearLogoCache();
  assert.equal(await loadLogo(URLOK, ENVOK, 600, async () => ({ ok: true, headers: { get: () => null }, body: null })), null);
});

test("logo: the HTTPS + host allow-list protection is intact (no request is made for a blocked URL) and redirects are refused", async () => {
  clearLogoCache();
  let calls = 0;
  const spy = async () => { calls++; return streamed({ total: PNG.length }).res; };
  assert.equal(await loadLogo("http://cdn.example.test/logo.png", ENVOK, 600, spy), null, "http is refused");
  assert.equal(await loadLogo("https://evil.example.org/logo.png", ENVOK, 600, spy), null, "host not on the allow-list");
  assert.equal(await loadLogo("https://169.254.169.254/latest/meta-data", ENVOK, 600, spy), null, "internal address");
  assert.equal(await loadLogo("https://user:pw@cdn.example.test/logo.png", ENVOK, 600, spy), null, "credentials in the URL");
  assert.equal(await loadLogo(null, ENVOK, 600, spy), null);
  assert.equal(calls, 0, "fetch was never called for any blocked URL");
  let init;
  await loadLogo(URLOK, ENVOK, 600, async (_u, i) => { init = i; return streamed({ total: PNG.length }).res; });
  assert.equal(init.redirect, "error");
  assert.ok(init.signal, "a timeout signal is attached");
});

test("logo: the loader no longer reads the whole body into memory", () => {
  const src = read("./invoice-logo.util.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.ok(!/arrayBuffer\(\)/.test(src), "no res.arrayBuffer()");
  assert.match(src, /getReader\(\)/);
  assert.match(src, /total > maxBytes/);
});

// ------------------------------------------------------------------------------------------------ 4. redaction (unit)
test("redaction: addresses, numbers, credentials and tokens go; status codes, hosts and wording stay", () => {
  const r = (s, secrets) => redactErrorText(s, secrets);
  assert.equal(r("Recipient address rejected: User unknown <jane.doe@example.com>"), "Recipient address rejected: User unknown <[redacted-email]>");
  assert.equal(r("550 5.1.1 <a+b@x.co.uk>: user unknown from 10.0.0.12 port 587"), "550 5.1.1 <[redacted-email]>: user unknown from 10.0.0.12 port 587");
  assert.ok(!/hunter2/.test(r("login failed password=hunter2 for x", ["hunter2"])));
  assert.ok(!/hunter2/.test(r("login failed for hunter2", ["hunter2"])));
  assert.ok(!/01712345678|1712-345678/.test(r("call 01712345678 or +880 1712-345678")));
  assert.equal(r("connect ECONNREFUSED 127.0.0.1:587"), "connect ECONNREFUSED 127.0.0.1:587");
  assert.ok(!/abcdefghijklmnop1234/.test(r("Authorization: Bearer abcdefghijklmnop1234")));
  assert.ok(!/pw/.test(r("https://user:pw@smtp.host/x")));
  assert.ok(!/a{40}/.test(r("token " + "a".repeat(40))));
  assert.ok(r("x".repeat(1000)).length <= 300);
  for (const s of ["<a@b.com> rejected", "pw=secret value", "call 01712345678"]) assert.equal(r(r(s)), r(s), "idempotent");
  assert.equal(sanitizeErrorCode("ECONNREFUSED"), "ECONNREFUSED");
  assert.equal(sanitizeErrorCode("SMTP_550"), "SMTP_550");
  assert.equal(sanitizeErrorCode("jane@example.com"), "ERROR");
  assert.equal(sanitizeErrorCode(""), null);
});
