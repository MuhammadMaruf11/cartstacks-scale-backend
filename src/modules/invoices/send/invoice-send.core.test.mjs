// Run with: npm run test:invoice-send
// 12CE - bulk invoice sending: the orchestration (permissions, delivery configuration, recipient validation, duplicate protection,
// partial failure, retry, reports) against an in-memory fake of every dependency. No database, no SMTP, no PDF renderer.
import test from "node:test";
import assert from "node:assert/strict";
import {
  SEND_MAX_RECORDS, SENDING_STALE_MS, validateRecipient, maskEmail, requiredPermissions, decideDelivery, effectiveStatus, sendKey, resendKey,
  buildInvoiceMail, checkSend, runSend, csvCell, buildResultsCsv, buildDeliveryReportCsv, latestPerInvoice, sendFingerprint,
} from "./invoice-send.core.ts";
import { ExportGuard, ExportError } from "../export/invoice-export.core.ts";

// ------------------------------------------------------------------------------------------------ fake world
const T0 = new Date("2026-11-28T10:00:00.000Z");

function world(opts = {}) {
  const w = {
    now: new Date(T0),
    perms: new Set(opts.perms ?? ["invoices.send", "orders.view", "invoices.view", "invoices.manage"]),
    channel: opts.channel ?? { configured: true, problems: [] },
    verify: opts.verify ?? { ok: true },
    candidates: new Map(), // id -> candidate (ORDERS: key order id; INVOICES: key invoice id)
    rows: [], // delivery rows
    mails: [],
    issued: [],
    audits: [],
    mailPlan: opts.mailPlan ?? (() => ({ outcome: "ACCEPTED", provider: "smtp", messageId: "<m@x>" })),
    renderPlan: opts.renderPlan ?? (() => Buffer.from("%PDF-fake")),
    auditThrows: !!opts.auditThrows,
    seq: 0,
    clockMs: 0,
    clockStep: opts.clockStep ?? 0,
    insertHook: null,
  };
  const uid = (p) => `${p}${++w.seq}`;
  const store = {
    async findByDedupeKey(k) { const r = w.rows.find((x) => x.dedupeKey === k); return r ? { ...r } : null; },
    async findLatestFor(invoiceId, lower) {
      const r = [...w.rows].filter((x) => x.invoiceId === invoiceId && x.recipient.toLowerCase() === lower).sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).at(0);
      return r ? { ...r } : null; // a copy, like a database read
    },
    async insert(n) {
      if (w.insertHook) { w.insertHook(n); w.insertHook = null; }
      const dup = n.dedupeKey && w.rows.find((r) => r.dedupeKey === n.dedupeKey);
      if (dup) return { row: { ...dup }, created: false };
      const row = { id: uid("d"), channel: "EMAIL", providerId: null, providerMessageId: null, errorCode: null, errorMessage: null, sentAt: null, createdAt: new Date(w.now), updatedAt: new Date(w.now), ...n };
      w.rows.push(row);
      return { row: { ...row }, created: true };
    },
    async claim(row, patch) {
      const cur = w.rows.find((r) => r.id === row.id);
      if (!cur || cur.status !== row.status || cur.updatedAt.getTime() !== row.updatedAt.getTime()) return null;
      Object.assign(cur, patch, { updatedAt: new Date(w.now) });
      return { ...cur };
    },
    async finish(id, patch) {
      const cur = w.rows.find((r) => r.id === id);
      Object.assign(cur, patch, { updatedAt: new Date(w.now) });
      return { ...cur };
    },
  };
  const deps = {
    hasPermission: async (k) => w.perms.has(k),
    channelStatus: () => w.channel,
    verifyChannel: async () => w.verify,
    findIdsByFilter: async (source, filter, cap) => {
      const ids = [...w.candidates.values()].filter((c) => !filter.status || c.status === filter.status).map((c) => c.id);
      if (ids.length > cap) throw new ExportError(400, "TOO_MANY", "too many");
      return { ids, total: ids.length };
    },
    loadCandidates: async (_s, ids) => ids.map((i) => w.candidates.get(i)).filter(Boolean),
    issueInvoice: async (orderId) => {
      const c = [...w.candidates.values()].find((x) => x.orderId === orderId);
      if (opts.issueThrows) throw new Error("boom");
      w.issued.push(orderId);
      c.invoiceId = `inv-${orderId}`;
      c.invoiceNumber = `INV-${orderId}`;
      return { invoiceId: c.invoiceId, invoiceNumber: c.invoiceNumber, created: true };
    },
    loadRecord: async (invoiceId) => ({ id: invoiceId }),
    renderPdf: async (rec) => w.renderPlan(rec),
    storeName: async () => "Bikubuy",
    sendMail: async (mail) => {
      const plan = w.mailPlan(mail, w.mails.length);
      w.mails.push(mail);
      if (plan instanceof Error) throw plan;
      return plan;
    },
    store,
    audit: async (e) => { if (w.auditThrows) throw new Error("audit down"); w.audits.push(e); },
    now: () => new Date(w.now),
    uuid: () => uid("batch-uuid-"),
    clock: () => { w.clockMs += w.clockStep; return w.clockMs; },
    log: () => {},
  };
  w.deps = deps;
  w.ctx = (actorId = "u1", extra = {}) => ({ actorId, guard: new ExportGuard(3), ...extra });
  w.add = (id, over = {}) => {
    const c = {
      id, orderId: over.orderId ?? id, orderNumber: `BK-${id}`, status: "CONFIRMED", deletedAt: null, offloadedAt: null,
      invoiceId: `inv-${id}`, invoiceNumber: `INV-${id}`, customerEmail: `${id}@example.com`, customerName: `Cust ${id}`, total: 100, ...over,
    };
    w.candidates.set(id, c);
    return c;
  };
  return w;
}
const REQ = (over = {}) => ({ source: "ORDERS", ids: ["a"], requestId: "req-00000001", ...over });
const rej = async (p, code, status) => {
  await assert.rejects(p, (e) => e instanceof ExportError && e.code === code && (status === undefined || e.status === status), `expected ExportError ${code}`);
};

// ------------------------------------------------------------------------------------------------ recipient
test("recipient: one plain valid address passes, normalised for the duplicate key", () => {
  const r = validateRecipient("  Jane.Doe+inv@Example.COM ");
  assert.equal(r.ok, true);
  assert.equal(r.email, "Jane.Doe+inv@Example.COM");
  assert.equal(r.lower, "jane.doe+inv@example.com");
});

test("recipient: missing is NO_EMAIL; malformed, multiple or header-smuggling addresses are INVALID_EMAIL", () => {
  for (const v of [null, undefined, "", "   "]) assert.equal(validateRecipient(v).code, "NO_EMAIL");
  for (const v of ["nope", "a@b", "a@@b.com", "a b@c.com", "a@b.com,c@d.com", "a@b.com;c@d.com", "<a@b.com>", "a@b.com\r\nBcc: x@y.com", "a..b@c.com", ".a@c.com", "a.@c.com", "a@-b.com", `${"x".repeat(65)}@b.com`, `a@${"b".repeat(250)}.com`, "a@b.c"]) {
    const r = validateRecipient(v);
    assert.equal(r.ok, false, v);
    assert.equal(r.code, "INVALID_EMAIL", v);
  }
});

test("recipient: masked everywhere it is shown", () => {
  assert.equal(maskEmail("jane@example.com"), "j***@example.com");
  assert.equal(maskEmail(null), null);
  assert.equal(maskEmail("x"), "***");
});

// ------------------------------------------------------------------------------------------------ permissions (backend authorization)
test("permissions: derived from the request source on the server", () => {
  assert.deepEqual(requiredPermissions({ source: "ORDERS" }), ["invoices.send", "orders.view"]);
  assert.deepEqual(requiredPermissions({ source: "INVOICES" }), ["invoices.send", "invoices.view"]);
});

test("authorization: without invoices.send nothing is read, issued, rendered or sent (check and send)", async () => {
  for (const perms of [[], ["orders.view", "invoices.view", "invoices.export", "invoices.print", "invoices.manage"]]) {
    const w = world({ perms });
    w.add("a");
    await rej(runSend(REQ(), w.ctx(), w.deps), "PERMISSION_DENIED", 403);
    await rej(checkSend(REQ(), w.ctx(), w.deps), "PERMISSION_DENIED", 403);
    assert.equal(w.mails.length, 0);
    assert.equal(w.rows.length, 0);
    assert.equal(w.issued.length, 0);
    assert.equal(w.audits.length, 0);
  }
});

test("authorization: the view permission of the SOURCE is required too (ORDERS: orders.view, INVOICES: invoices.view)", async () => {
  const w1 = world({ perms: ["invoices.send", "invoices.view"] });
  w1.add("a");
  await rej(runSend(REQ({ source: "ORDERS" }), w1.ctx(), w1.deps), "PERMISSION_DENIED", 403);
  const r = await runSend(REQ({ source: "INVOICES" }), w1.ctx(), w1.deps);
  assert.equal(r.summary.sent, 1);
  const w2 = world({ perms: ["invoices.send", "orders.view"] });
  w2.add("a");
  await rej(runSend(REQ({ source: "INVOICES" }), w2.ctx(), w2.deps), "PERMISSION_DENIED", 403);
  assert.equal((await runSend(REQ({ source: "ORDERS" }), w2.ctx(), w2.deps)).summary.sent, 1);
});

test("authorization: a missing invoice is issued only for a caller with invoices.manage; otherwise it is skipped, never issued", async () => {
  const w = world({ perms: ["invoices.send", "orders.view"] });
  w.add("a", { invoiceId: null, invoiceNumber: null });
  const r = await runSend(REQ(), w.ctx(), w.deps);
  assert.equal(r.results[0].outcome, "SKIPPED");
  assert.equal(r.results[0].code, "NO_PERMISSION_TO_ISSUE");
  assert.equal(w.issued.length, 0);
  assert.equal(w.mails.length, 0);
  assert.equal(w.rows.length, 0);
});

test("authorization: the Invoice Management source never issues an invoice (it only lists existing ones)", async () => {
  const w = world();
  w.add("i1", { invoiceId: "i1", invoiceNumber: "INV-1" });
  const r = await runSend(REQ({ source: "INVOICES", ids: ["i1"] }), w.ctx(), w.deps);
  assert.equal(r.summary.sent, 1);
  assert.equal(w.issued.length, 0);
});

// ------------------------------------------------------------------------------------------------ delivery configuration
test("channel: not configured => 409 before anything is written, issued or sent (no fake success)", async () => {
  const w = world({ channel: { configured: false, problems: ["SMTP_HOST is not set"] } });
  w.add("a");
  w.add("b", { invoiceId: null, invoiceNumber: null });
  await rej(runSend(REQ({ ids: ["a", "b"] }), w.ctx(), w.deps), "DELIVERY_NOT_CONFIGURED", 409);
  assert.equal(w.rows.length, 0);
  assert.equal(w.mails.length, 0);
  assert.equal(w.issued.length, 0);
  assert.equal(w.audits.length, 0);
});

test("channel: a provider that cannot be reached / refuses our login => 503 before anything is written or issued", async () => {
  const w = world({ verify: { ok: false, code: "EAUTH" } });
  w.add("a", { invoiceId: null, invoiceNumber: null });
  await assert.rejects(runSend(REQ(), w.ctx(), w.deps), (e) => e.code === "DELIVERY_UNAVAILABLE" && e.status === 503 && /EAUTH/.test(e.message));
  assert.equal(w.rows.length + w.mails.length + w.issued.length, 0);
});

test("channel: the dry run reports the configuration and still writes nothing", async () => {
  const w = world({ channel: { configured: false, problems: ["SMTP_HOST is not set"] } });
  w.add("a");
  const c = await checkSend(REQ(), w.ctx(), w.deps);
  assert.equal(c.channel.configured, false);
  assert.deepEqual(c.channel.problems, ["SMTP_HOST is not set"]);
  assert.equal(w.rows.length + w.mails.length + w.audits.length, 0);
});

// ------------------------------------------------------------------------------------------------ happy path + audit
test("send: every invoice is sent as a PDF attachment, recorded SENT, audited per invoice and per run, with no address in the audit", async () => {
  const w = world();
  ["a", "b", "c"].forEach((id) => w.add(id));
  const r = await runSend(REQ({ ids: ["a", "b", "c"] }), w.ctx("admin-7"), w.deps);
  assert.equal(r.summary.requested, 3);
  assert.equal(r.summary.sent, 3);
  assert.deepEqual(r.results.map((x) => x.outcome), ["SENT", "SENT", "SENT"]);
  assert.equal(w.mails.length, 3);
  for (const m of w.mails) {
    assert.equal(m.attachments.length, 1);
    assert.equal(m.attachments[0].contentType, "application/pdf");
    assert.match(m.attachments[0].filename, /^INV-[a-z]\.pdf$/);
    assert.ok(Buffer.isBuffer(m.attachments[0].content));
  }
  assert.ok(w.rows.every((x) => x.status === "SENT" && x.sentAt && x.requestedById === "admin-7" && x.batchId === r.summary.batchId && x.providerMessageId));
  const per = w.audits.filter((a) => a.action === "invoice.send");
  assert.equal(per.length, 3);
  assert.ok(per.every((a) => a.actorId === "admin-7" && a.module === "invoices" && a.after.status === "SENT"));
  const sum = w.audits.filter((a) => a.action === "invoice.bulk_send");
  assert.equal(sum.length, 1);
  assert.equal(sum[0].after.sent, 3);
  assert.equal(JSON.stringify(w.audits).includes("@example.com"), false, "no customer address in any audit row");
  assert.ok(r.results.every((x) => x.recipient && x.recipient.includes("***")), "results carry masked addresses only");
});

test("send: the email is built from escaped values", () => {
  const m = buildInvoiceMail({ to: "a@b.com", invoiceNumber: "INV-1", orderNumber: "BK-1", customerName: "<script>x</script>", total: 99.5, storeName: "Shop & Co", pdf: Buffer.from("x") });
  assert.ok(!m.html.includes("<script>"));
  assert.match(m.html, /&lt;script&gt;/);
  assert.match(m.html, /Shop &amp; Co/);
  assert.equal(m.subject.includes("\n"), false);
  assert.match(m.text, /INV-1/);
});

// ------------------------------------------------------------------------------------------------ partial failure, retry
test("partial failure: each record gets its own honest result; the others are not affected", async () => {
  const w = world({
    mailPlan: (mail) => {
      if (mail.to === "temp@example.com") return { outcome: "TEMPORARY", provider: "smtp", code: "ECONNREFUSED", message: "Email failed: connect ECONNREFUSED" };
      if (mail.to === "perm@example.com") return { outcome: "PERMANENT", provider: "smtp", code: "SMTP_550", message: "Email failed: mailbox unavailable" };
      if (mail.to === "unk@example.com") return { outcome: "UNKNOWN", provider: "smtp", code: "ETIMEDOUT", message: "Email failed: timeout" };
      return { outcome: "ACCEPTED", provider: "smtp", messageId: "<ok@x>" };
    },
  });
  w.add("ok");
  w.add("temp", { customerEmail: "temp@example.com" });
  w.add("perm", { customerEmail: "perm@example.com" });
  w.add("unk", { customerEmail: "unk@example.com" });
  w.add("noemail", { customerEmail: null });
  w.add("bad", { customerEmail: "not an email" });
  const r = await runSend(REQ({ ids: ["ok", "temp", "perm", "unk", "noemail", "bad"] }), w.ctx(), w.deps);
  const by = Object.fromEntries(r.results.map((x) => [x.id, x]));
  assert.equal(by.ok.outcome, "SENT");
  assert.equal(by.temp.outcome, "FAILED");
  assert.equal(by.temp.retryable, true);
  assert.equal(by.perm.outcome, "FAILED");
  assert.equal(by.perm.retryable, false);
  assert.equal(by.unk.outcome, "UNKNOWN");
  assert.equal(by.unk.retryable, false);
  assert.equal(by.noemail.outcome, "SKIPPED");
  assert.equal(by.noemail.code, "NO_EMAIL");
  assert.equal(by.bad.code, "INVALID_EMAIL");
  assert.equal(w.mails.length, 4, "no mail for the two records without a usable address");
  assert.deepEqual([r.summary.sent, r.summary.failed, r.summary.unknown, r.summary.skipped, r.summary.requested], [1, 2, 1, 2, 6]);
  assert.equal(w.rows.length, 4, "no delivery row for a record that was never attempted");
  assert.equal(w.rows.find((x) => x.recipient === "temp@example.com").status, "FAILED");
  assert.equal(w.rows.find((x) => x.recipient === "unk@example.com").status, "UNKNOWN");
});

test("partial failure: a throwing renderer fails only that record and leaves it retryable", async () => {
  let calls = 0;
  const w = world({ renderPlan: (rec) => { calls++; if (rec.id === "inv-b") throw new Error("font missing"); return Buffer.from("%PDF"); } });
  ["a", "b", "c"].forEach((id) => w.add(id));
  const r = await runSend(REQ({ ids: ["a", "b", "c"] }), w.ctx(), w.deps);
  assert.deepEqual(r.results.map((x) => x.outcome), ["SENT", "FAILED", "SENT"]);
  assert.equal(r.results[1].code, "RENDER_FAILED");
  assert.equal(r.results[1].retryable, true);
  assert.equal(w.mails.length, 2);
  assert.equal(calls, 3);
});

test("no fake success: an adapter that throws is UNKNOWN (never SENT), and its row is not left SENDING", async () => {
  const w = world({ mailPlan: () => new Error("socket exploded") });
  w.add("a");
  const r = await runSend(REQ(), w.ctx(), w.deps);
  assert.equal(r.results[0].outcome, "UNKNOWN");
  assert.equal(w.rows[0].status, "UNKNOWN");
  assert.equal(r.summary.sent, 0);
});

test("retry: only FAILED deliveries are retried, on the SAME row (attempts + 1); SENT ones are left alone", async () => {
  let failing = true;
  const w = world({ mailPlan: (mail) => (mail.to === "b@example.com" && failing ? { outcome: "TEMPORARY", code: "ECONNREFUSED", message: "down" } : { outcome: "ACCEPTED", messageId: "<m>" }) });
  w.add("a");
  w.add("b");
  const first = await runSend(REQ({ ids: ["a", "b"] }), w.ctx(), w.deps);
  assert.deepEqual(first.results.map((x) => x.outcome), ["SENT", "FAILED"]);
  failing = false;
  const mailsBefore = w.mails.length;
  const retry = await runSend(REQ({ ids: ["a", "b"], intent: "RETRY", requestId: "req-00000002" }), w.ctx(), w.deps);
  assert.deepEqual(retry.results.map((x) => x.outcome), ["SKIPPED", "SENT"]);
  assert.equal(retry.results[0].code, "NOT_FAILED");
  assert.equal(w.mails.length, mailsBefore + 1, "only the failed one was sent again");
  assert.equal(w.rows.length, 2, "same rows, no new ones");
  const b = w.rows.find((x) => x.recipient === "b@example.com");
  assert.equal(b.status, "SENT");
  assert.equal(b.attempts, 2);
  assert.equal(b.errorCode, null);
  assert.equal(b.requestId, "req-00000002");
});

test("retry: a RETRY never issues an invoice and never sends a record that was never attempted", async () => {
  const w = world();
  w.add("n", { invoiceId: null, invoiceNumber: null });
  w.add("fresh");
  const r = await runSend(REQ({ ids: ["n", "fresh"], intent: "RETRY" }), w.ctx(), w.deps);
  assert.deepEqual(r.results.map((x) => x.code), ["NOT_FAILED", "NOT_FAILED"]);
  assert.equal(w.issued.length + w.mails.length + w.rows.length, 0);
});

test("retry: an address the mail server refused is not retryable until the order email changes (then it is a new row)", async () => {
  const w = world({ mailPlan: (mail) => (mail.to === "bad@example.com" ? { outcome: "PERMANENT", code: "SMTP_550", message: "no such user" } : { outcome: "ACCEPTED" }) });
  w.add("a", { customerEmail: "bad@example.com" });
  await runSend(REQ(), w.ctx(), w.deps);
  const again = await runSend(REQ({ intent: "RETRY", requestId: "req-00000002" }), w.ctx(), w.deps);
  assert.equal(again.results[0].outcome, "FAILED");
  assert.equal(again.results[0].retryable, false);
  assert.match(again.results[0].reason, /Correct the customer email/);
  assert.equal(w.mails.length, 1);
  // the customer's address is corrected on the order: a normal send is a new (invoice, address) pair
  w.candidates.get("a").customerEmail = "good@example.com";
  const fixed = await runSend(REQ({ requestId: "req-00000003" }), w.ctx(), w.deps);
  assert.equal(fixed.results[0].outcome, "SENT");
  assert.equal(w.rows.length, 2);
});

// ------------------------------------------------------------------------------------------------ duplicate protection
test("idempotency: sending the same selection again sends nothing (ALREADY_SENT); no second row, no second mail", async () => {
  const w = world();
  ["a", "b"].forEach((id) => w.add(id));
  await runSend(REQ({ ids: ["a", "b"] }), w.ctx(), w.deps);
  const again = await runSend(REQ({ ids: ["a", "b"], requestId: "req-00000002" }), w.ctx(), w.deps);
  assert.deepEqual(again.results.map((x) => x.outcome), ["ALREADY_SENT", "ALREADY_SENT"]);
  assert.equal(w.mails.length, 2);
  assert.equal(w.rows.length, 2);
  assert.equal(again.summary.alreadySent, 2);
});

test("idempotency: an explicit resend sends another copy once; the SAME resend request repeated sends nothing more", async () => {
  const w = world();
  w.add("a");
  await runSend(REQ(), w.ctx(), w.deps);
  const r1 = await runSend(REQ({ resend: true, requestId: "resend-0001" }), w.ctx(), w.deps);
  assert.equal(r1.results[0].outcome, "SENT");
  assert.equal(w.mails.length, 2);
  assert.equal(w.rows.length, 2);
  assert.equal(w.rows[1].dedupeKey, resendKey("inv-a", "a@example.com", "resend-0001"));
  const replay = await runSend(REQ({ resend: true, requestId: "resend-0001" }), w.ctx(), w.deps);
  assert.equal(replay.results[0].outcome, "ALREADY_SENT");
  assert.equal(w.mails.length, 2, "a retried HTTP call of the same resend never delivers a third copy");
});

test("idempotency: the dedupe key is the invoice + the lower-cased address (a changed address is a different delivery)", () => {
  assert.equal(sendKey("i1", "a@b.com"), "invoice-send:i1:a@b.com");
  assert.notEqual(sendKey("i1", "a@b.com"), sendKey("i1", "c@b.com"));
  assert.notEqual(sendKey("i1", "a@b.com"), sendKey("i2", "a@b.com"));
});

test("idempotency: a concurrent request that inserts the row first owns the send; this one reports it and sends nothing", async () => {
  const w = world();
  w.add("a");
  w.insertHook = (n) => w.rows.push({ id: "winner", channel: "EMAIL", providerId: null, providerMessageId: null, errorCode: null, errorMessage: null, sentAt: null, createdAt: new Date(w.now), updatedAt: new Date(w.now), ...n });
  const r = await runSend(REQ(), w.ctx(), w.deps);
  assert.equal(r.results[0].outcome, "IN_PROGRESS");
  assert.equal(r.results[0].deliveryId, "winner");
  assert.equal(w.mails.length, 0);
});

test("idempotency: two simultaneous identical requests from one user => the second is refused (409), only one set of mails", async () => {
  const w = world();
  w.add("a");
  const ctx = w.ctx();
  let release;
  w.deps.verifyChannel = () => new Promise((res) => { release = () => res({ ok: true }); });
  const first = runSend(REQ(), ctx, w.deps);
  await new Promise((r) => setImmediate(r));
  await rej(runSend(REQ({ requestId: "req-00000002" }), ctx, w.deps), "EXPORT_IN_PROGRESS", 409);
  release();
  const r = await first;
  assert.equal(r.summary.sent, 1);
  assert.equal(w.mails.length, 1);
  // and the guard is released afterwards
  const again = await runSend(REQ({ requestId: "req-00000003" }), ctx, { ...w.deps, verifyChannel: async () => ({ ok: true }) });
  assert.equal(again.results[0].outcome, "ALREADY_SENT");
});

test("idempotency: two claims of one FAILED row => exactly one wins (optimistic updatedAt check)", async () => {
  const w = world({ mailPlan: () => ({ outcome: "TEMPORARY", code: "ECONNREFUSED", message: "down" }) });
  w.add("a");
  await runSend(REQ(), w.ctx(), w.deps);
  const seen = await w.deps.store.findLatestFor("inv-a", "a@example.com");
  const one = await w.deps.store.claim(seen, { status: "SENDING" });
  const two = await w.deps.store.claim(seen, { status: "SENDING" });
  assert.ok(one);
  assert.equal(two, null);
});

test("unknown outcome: never re-sent automatically; a person must confirm, then it is retried on the same row", async () => {
  let n = 0;
  const w = world({ mailPlan: () => (n++ === 0 ? { outcome: "UNKNOWN", code: "ETIMEDOUT", message: "timeout" } : { outcome: "ACCEPTED", messageId: "<m>" }) });
  w.add("a");
  await runSend(REQ(), w.ctx(), w.deps);
  const blocked = await runSend(REQ({ requestId: "req-00000002" }), w.ctx(), w.deps);
  assert.equal(blocked.results[0].outcome, "UNKNOWN");
  assert.equal(w.mails.length, 1);
  const blockedRetry = await runSend(REQ({ intent: "RETRY", requestId: "req-00000003" }), w.ctx(), w.deps);
  assert.equal(blockedRetry.results[0].outcome, "UNKNOWN");
  assert.equal(w.mails.length, 1);
  const confirmed = await runSend(REQ({ confirmUnknown: true, requestId: "req-00000004" }), w.ctx(), w.deps);
  assert.equal(confirmed.results[0].outcome, "SENT");
  assert.equal(w.mails.length, 2);
  assert.equal(w.rows.length, 1);
  assert.equal(w.rows[0].attempts, 2);
});

test("crash safety: a SENDING row that is too old is an UNKNOWN one (not re-sent without confirmation); a fresh one is IN_PROGRESS", async () => {
  const w = world();
  w.add("a");
  const stale = { id: "d0", invoiceId: "inv-a", recipient: "a@example.com", dedupeKey: sendKey("inv-a", "a@example.com"), status: "SENDING", attempts: 1, updatedAt: new Date(T0.getTime() - SENDING_STALE_MS - 1000), createdAt: new Date(T0), sentAt: null, errorCode: null };
  assert.equal(effectiveStatus(stale, T0), "UNKNOWN");
  assert.equal(effectiveStatus({ ...stale, updatedAt: new Date(T0.getTime() - 1000) }, T0), "SENDING");
  w.rows.push({ ...stale, orderId: "a", invoiceNumber: "INV-a", orderNumber: "BK-a", channel: "EMAIL", batchId: "b0", requestedById: "u1", requestId: "x", providerId: null, providerMessageId: null, errorMessage: null, lastAttemptAt: null });
  const r = await runSend(REQ(), w.ctx(), w.deps);
  assert.equal(r.results[0].outcome, "UNKNOWN");
  assert.equal(w.mails.length, 0);
  w.rows[0].updatedAt = new Date(w.now.getTime() - 1000);
  const r2 = await runSend(REQ({ requestId: "req-00000002" }), w.ctx(), w.deps);
  assert.equal(r2.results[0].outcome, "IN_PROGRESS");
  assert.equal(w.mails.length, 0);
});

test("decision table", () => {
  const row = (status, extra = {}) => ({ id: "d", status, attempts: 1, updatedAt: T0, errorCode: null, ...extra });
  const o = { intent: "SEND", resend: false, confirmUnknown: false, now: T0 };
  assert.equal(decideDelivery(null, o).kind, "SEND_NEW");
  assert.equal(decideDelivery(null, { ...o, intent: "RETRY" }).kind, "NOT_FAILED");
  assert.equal(decideDelivery(row("SENT"), o).kind, "ALREADY_SENT");
  assert.equal(decideDelivery(row("SENT"), { ...o, resend: true }).kind, "RESEND");
  assert.equal(decideDelivery(row("SENT"), { ...o, intent: "RETRY" }).kind, "NOT_FAILED");
  assert.equal(decideDelivery(row("SENDING"), o).kind, "IN_PROGRESS");
  assert.equal(decideDelivery(row("FAILED"), o).kind, "RETRY");
  assert.equal(decideDelivery(row("FAILED", { errorCode: "REJECTED" }), o).kind, "NOT_RETRYABLE");
  assert.equal(decideDelivery(row("UNKNOWN"), o).kind, "UNKNOWN_BLOCKED");
  assert.equal(decideDelivery(row("UNKNOWN"), { ...o, confirmUnknown: true }).kind, "RETRY_UNKNOWN");
});

// ------------------------------------------------------------------------------------------------ eligibility
test("eligibility: deleted, not-yet-invoiceable and unknown records cannot be sent; offloaded ones only when their invoice is a frozen snapshot", async () => {
  const w = world();
  w.add("del", { deletedAt: new Date("2026-11-01") });
  w.add("offNoInvoice", { offloadedAt: new Date("2026-11-01"), invoiceId: null, invoiceNumber: null });
  w.add("offLegacy", { offloadedAt: new Date("2026-11-01"), invoiceFrozen: false }); // invoice predates snapshots: its items are only in the package
  w.add("offFrozen", { offloadedAt: new Date("2026-11-01"), invoiceFrozen: true }); // 12CF-Final: an issued invoice stays sendable
  w.add("pend", { status: "PENDING", invoiceId: null, invoiceNumber: null });
  w.add("ok");
  const r = await runSend(REQ({ ids: ["del", "offNoInvoice", "offLegacy", "offFrozen", "pend", "ok", "ghost"], confirmUnknown: true, resend: true }), w.ctx(), w.deps);
  const by = Object.fromEntries(r.results.map((x) => [x.id, x]));
  assert.equal(by.del.code, "ORDER_DELETED");
  assert.equal(by.offNoInvoice.code, "ORDER_OFFLOADED");
  assert.equal(by.offLegacy.code, "ORDER_OFFLOADED");
  assert.match(by.offLegacy.reason, /no frozen snapshot/);
  assert.equal(by.offFrozen.outcome, "SENT");
  assert.equal(by.pend.code, "NOT_INVOICEABLE");
  assert.equal(by.ghost.code, "NOT_FOUND");
  assert.equal(by.ok.outcome, "SENT");
  assert.equal(w.mails.length, 2);
  assert.equal(w.issued.length, 0);
  assert.ok(["del", "offNoInvoice", "offLegacy", "pend", "ghost"].every((id) => by[id].outcome === "SKIPPED"));
});

test("eligibility: a DELETED order that already has an invoice is still refused (the existing rule is not bypassed)", async () => {
  const w = world();
  w.add("d", { deletedAt: new Date() });
  const r = await runSend(REQ({ ids: ["d"] }), w.ctx(), w.deps);
  assert.equal(r.results[0].code, "ORDER_DELETED");
  assert.equal(w.mails.length + w.rows.length, 0);
});

test("generate + send: a missing invoice is issued first (once) and then sent; an order with an unusable address is NOT issued", async () => {
  const w = world();
  w.add("new", { invoiceId: null, invoiceNumber: null });
  w.add("noaddr", { invoiceId: null, invoiceNumber: null, customerEmail: null });
  const r = await runSend(REQ({ ids: ["new", "noaddr"] }), w.ctx(), w.deps);
  assert.equal(r.results[0].outcome, "SENT");
  assert.equal(r.results[0].issuedNow, true);
  assert.equal(r.results[0].invoiceNumber, "INV-new");
  assert.equal(r.results[1].code, "NO_EMAIL");
  assert.deepEqual(w.issued, ["new"]);
  assert.equal(r.summary.issuedNow, 1);
});

test("generate + send: an invoice that cannot be issued is reported on its record, the others still go out", async () => {
  const w = world({ issueThrows: true });
  w.add("new", { invoiceId: null, invoiceNumber: null });
  w.add("old");
  const r = await runSend(REQ({ ids: ["new", "old"] }), w.ctx(), w.deps);
  assert.equal(r.results[0].code, "ISSUE_FAILED");
  assert.equal(r.results[1].outcome, "SENT");
});

// ------------------------------------------------------------------------------------------------ selection
test("selection: repeated ids are ignored and counted; one result per distinct id, in request order", async () => {
  const w = world();
  ["a", "b"].forEach((id) => w.add(id));
  const r = await runSend(REQ({ ids: ["b", "a", "b", "a"] }), w.ctx(), w.deps);
  assert.deepEqual(r.results.map((x) => x.id), ["b", "a"]);
  assert.equal(r.summary.duplicatesIgnored, 2);
  assert.equal(r.summary.requested, 2);
});

test("selection: ids and a filter together, nothing selected, and more than the cap are refused", async () => {
  const w = world();
  w.add("a");
  await rej(runSend(REQ({ ids: ["a"], filter: { status: "CONFIRMED" } }), w.ctx(), w.deps), "BAD_SELECTION", 400);
  await rej(runSend(REQ({ ids: [] }), w.ctx(), w.deps), "NOTHING_SELECTED", 400);
  await rej(runSend(REQ({ ids: Array.from({ length: SEND_MAX_RECORDS + 1 }, (_, i) => `x${i}`) }), w.ctx(), w.deps), "TOO_MANY", 400);
  assert.equal(w.mails.length, 0);
});

test("selection: all matching the filters resolves once, un-paged; a changed live count is refused (409) before anything is sent", async () => {
  const w = world();
  ["a", "b", "c"].forEach((id) => w.add(id));
  const r = await runSend({ source: "ORDERS", filter: { status: "CONFIRMED" }, expectedTotal: 3, requestId: "req-00000001" }, w.ctx(), w.deps);
  assert.equal(r.summary.mode, "filter");
  assert.equal(r.summary.sent, 3);
  const w2 = world();
  ["a", "b"].forEach((id) => w2.add(id));
  await assert.rejects(
    runSend({ source: "ORDERS", filter: {}, expectedTotal: 5, requestId: "req-00000001" }, w2.ctx(), w2.deps),
    (e) => e.code === "SELECTION_CHANGED" && e.status === 409 && e.details.actual === 2,
  );
  assert.equal(w2.mails.length, 0);
  await rej(runSend({ source: "ORDERS", filter: { status: "NOPE" }, requestId: "req-00000001" }, w2.ctx(), w2.deps), "NO_MATCH", 400);
});

test("requestId: required, one per click", async () => {
  const w = world();
  w.add("a");
  await rej(runSend(REQ({ requestId: "" }), w.ctx(), w.deps), "BAD_REQUEST_ID", 400);
  await rej(runSend(REQ({ requestId: "short" }), w.ctx(), w.deps), "BAD_REQUEST_ID", 400);
  await rej(runSend(REQ({ requestId: "has space in it" }), w.ctx(), w.deps), "BAD_REQUEST_ID", 400);
  assert.equal(w.mails.length, 0);
});

// ------------------------------------------------------------------------------------------------ partial run (time budget)
test("time budget: records not reached are NOT_ATTEMPTED (never silently dropped), nothing for them is written, and a second call finishes them", async () => {
  const w = world({ clockStep: 400 });
  ["a", "b", "c", "d", "e"].forEach((id) => w.add(id));
  const ids = ["a", "b", "c", "d", "e"];
  const r = await runSend(REQ({ ids }), w.ctx("u1", { timeBudgetMs: 1000 }), w.deps);
  assert.equal(r.results.length, 5);
  assert.equal(r.summary.partial, true);
  const sent = r.results.filter((x) => x.outcome === "SENT").map((x) => x.id);
  const rest = r.results.filter((x) => x.outcome === "NOT_ATTEMPTED");
  assert.ok(sent.length >= 1 && rest.length >= 1 && sent.length + rest.length === 5);
  assert.ok(rest.every((x) => x.retryable && x.code === "TIME_BUDGET" && x.deliveryId === null));
  assert.equal(w.rows.length, sent.length);
  const batch = r.summary.batchId;
  w.clockStep = 0;
  const second = await runSend(REQ({ ids: rest.map((x) => x.id), requestId: "req-00000002", batchId: batch }), w.ctx(), w.deps);
  assert.equal(second.summary.sent, rest.length);
  assert.equal(second.summary.batchId, batch, "a continuation keeps the batch");
  assert.equal(w.mails.length, 5);
  assert.equal(new Set(w.rows.map((x) => x.invoiceId)).size, 5, "every invoice exactly once");
});

// ------------------------------------------------------------------------------------------------ audit failure
test("audit: a failing audit write never turns a delivered invoice into an error or a retry", async () => {
  const w = world({ auditThrows: true });
  w.add("a");
  const r = await runSend(REQ(), w.ctx(), w.deps);
  assert.equal(r.results[0].outcome, "SENT");
  assert.equal(w.rows[0].status, "SENT");
});

test("record keeping: if the final row update fails after the server accepted the mail, the result is still SENT with a visible warning", async () => {
  const w = world();
  w.add("a");
  const realFinish = w.deps.store.finish;
  w.deps.store.finish = async () => { throw new Error("db down"); };
  const r = await runSend(REQ(), w.ctx(), w.deps);
  assert.equal(r.results[0].outcome, "SENT");
  assert.match(r.results[0].reason, /could not be updated/);
  w.deps.store.finish = realFinish;
});

// ------------------------------------------------------------------------------------------------ dry run
test("dry run: counts what would happen, writes nothing, sends nothing", async () => {
  const w = world({ mailPlan: (m) => (m.to === "f@example.com" ? { outcome: "TEMPORARY", code: "ECONNREFUSED", message: "x" } : { outcome: "ACCEPTED" }) });
  w.add("sent");
  w.add("f", { customerEmail: "f@example.com" });
  w.add("new", { invoiceId: null, invoiceNumber: null });
  w.add("bad", { customerEmail: "zzz" });
  w.add("del", { deletedAt: new Date() });
  await runSend(REQ({ ids: ["sent", "f"] }), w.ctx(), w.deps);
  const rows = w.rows.length, mails = w.mails.length, audits = w.audits.length;
  const c = await checkSend(REQ({ ids: ["sent", "f", "new", "bad", "del"] }), w.ctx(), w.deps);
  assert.equal(c.requested, 5);
  assert.equal(c.sendable, 3);
  assert.equal(c.willIssue, 1);
  assert.equal(c.alreadySent, 1);
  assert.equal(c.failedBefore, 1);
  assert.deepEqual(c.problems.map((p) => p.code).sort(), ["INVALID_EMAIL", "ORDER_DELETED"]);
  assert.deepEqual([w.rows.length, w.mails.length, w.audits.length], [rows, mails, audits]);
  const retry = await checkSend(REQ({ ids: ["sent", "f", "new"], intent: "RETRY" }), w.ctx(), w.deps);
  assert.equal(retry.sendable, 1);
  assert.equal(retry.willIssue, 0);
  assert.equal(retry.problems.filter((p) => p.code === "NOT_FAILED").length, 2);
});

// ------------------------------------------------------------------------------------------------ reports
test("reports: CSV cells are escaped and a formula in a customer-controlled value is neutralised", () => {
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
  assert.equal(csvCell("=HYPERLINK(\"x\")").startsWith("\"'="), true);
  assert.equal(csvCell("+1"), "'+1");
  assert.equal(csvCell("@x"), "'@x");
  assert.equal(csvCell(null), "");
  assert.equal(csvCell(5), "5");
});

test("reports: the result report has one line per record with the reason, and only masked addresses", async () => {
  const w = world({ mailPlan: (m) => (m.to === "f@example.com" ? { outcome: "TEMPORARY", code: "ECONNREFUSED", message: "down" } : { outcome: "ACCEPTED" }) });
  w.add("ok");
  w.add("f", { customerEmail: "f@example.com" });
  w.add("del", { deletedAt: new Date() });
  const r = await runSend(REQ({ ids: ["ok", "f", "del"] }), w.ctx(), w.deps);
  const csv = buildResultsCsv(r.results);
  const lines = csv.trim().split("\r\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^Reference,Order number,Invoice number,Result,Code,Reason/);
  assert.ok(lines.some((l) => l.includes("FAILED") && l.includes("ECONNREFUSED")));
  assert.ok(lines.some((l) => l.includes("SKIPPED") && l.includes("ORDER_DELETED")));
  assert.equal(csv.includes("@example.com") && /[^*]@example\.com/.test(csv.replace(/\*\*\*@example\.com/g, "")), false);
});

test("reports: the persisted batch report masks addresses and lists status / attempts / who", async () => {
  const w = world();
  w.add("a");
  await runSend(REQ(), w.ctx("admin-9"), w.deps);
  const csv = buildDeliveryReportCsv(w.rows);
  assert.match(csv, /admin-9/);
  assert.match(csv, /SENT/);
  assert.ok(!csv.includes("a@example.com"));
  assert.match(csv, /a\*\*\*@example\.com/);
});

test("list badges: the newest delivery per invoice, a stale SENDING shown as UNKNOWN", () => {
  const mk = (id, invoiceId, status, t, updated = t) => ({ id, invoiceId, status, recipient: "x@y.com", attempts: 1, errorCode: null, errorMessage: null, sentAt: null, createdAt: new Date(t), updatedAt: new Date(updated) });
  const m = latestPerInvoice([mk("1", "i", "FAILED", 1000), mk("2", "i", "SENT", 2000), mk("3", "j", "SENDING", 1000, T0.getTime() - SENDING_STALE_MS - 5)], T0);
  assert.equal(m.i.status, "SENT");
  assert.equal(m.i.deliveryId, "2");
  assert.equal(m.j.status, "UNKNOWN");
  assert.equal(m.i.recipient, "x***@y.com");
});

test("fingerprint: same user + same selection + same options is one identity; requestId is not part of it", () => {
  const a = sendFingerprint("u1", { source: "ORDERS", ids: ["b", "a"], requestId: "r1" });
  const b = sendFingerprint("u1", { source: "ORDERS", ids: ["a", "b", "a"], requestId: "r2" });
  assert.equal(a, b);
  assert.notEqual(a, sendFingerprint("u2", { source: "ORDERS", ids: ["a", "b"], requestId: "r1" }));
  assert.notEqual(a, sendFingerprint("u1", { source: "ORDERS", ids: ["a", "b"], resend: true, requestId: "r1" }));
});

// ------------------------------------------------------------------------------------------------ 12CF-Final: error privacy
const LEAKY = {
  addr: "rahim.customer@example.com",
  pass: "S3cretSmtpPass!",
  token: "tok_live_abcdefghijklmnopqrstuvwxyz0123456789",
  phone: "01712345678",
};
const leakyMessage = `Recipient address rejected: <${LEAKY.addr}> (login ${"billing@shop.test"} password=${LEAKY.pass} Bearer ${LEAKY.token} call ${LEAKY.phone})`;
// the delivery row's `recipient` / `dedupeKey` legitimately hold the address (needed to send, retry and de-duplicate; never returned): only its ERROR fields are checked
const errs = (rows) => JSON.stringify(rows.map((r) => ({ c: r.errorCode, m: r.errorMessage })));
const assertClean = (text, where) => {
  for (const v of [LEAKY.addr, LEAKY.pass, LEAKY.token, LEAKY.phone, "billing@shop.test"]) assert.ok(!String(text).includes(v), `${where} leaks ${v}`);
  assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(String(text).replace(/\*\*\*@[A-Za-z0-9.-]+/g, "")), `${where} contains an e-mail address`);
};

test("privacy: a provider error that echoes the recipient / credentials is redacted BEFORE it is stored and in every output (results, rows, audit, CSVs, status)", async () => {
  for (const outcome of ["TEMPORARY", "PERMANENT", "UNKNOWN", "AUTH"]) {
    const w = world({ mailPlan: () => ({ outcome, provider: "smtp", code: "SMTP_550", message: leakyMessage }) });
    w.add("a", { customerEmail: LEAKY.addr });
    const r = await runSend(REQ(), w.ctx("admin-1"), w.deps);
    const res = r.results[0];
    assert.notEqual(res.outcome, "SENT");
    // 1) stored row
    assertClean(w.rows[0].errorMessage, `row.errorMessage (${outcome})`);
    assert.ok(w.rows[0].errorMessage.length > 0, "technical detail is kept");
    assert.match(w.rows[0].errorMessage, /Recipient address rejected/);
    // 2) returned result + both CSVs + status badge + audit
    assertClean(JSON.stringify(r), `response (${outcome})`);
    assertClean(buildResultsCsv(r.results), `results CSV (${outcome})`);
    assertClean(buildDeliveryReportCsv(w.rows), `delivery CSV (${outcome})`);
    assertClean(JSON.stringify(latestPerInvoice(w.rows, w.now)), `status (${outcome})`);
    assertClean(JSON.stringify(w.audits), `audit (${outcome})`);
  }
});

test("privacy: render failures, issue failures and a throwing adapter cannot leak an address either", async () => {
  const w = world({ renderPlan: () => { throw new Error(`cannot draw invoice for ${LEAKY.addr} (${LEAKY.phone})`); } });
  w.add("a", { customerEmail: LEAKY.addr });
  const r1 = await runSend(REQ(), w.ctx(), w.deps);
  assert.equal(r1.results[0].code, "RENDER_FAILED");
  assertClean(JSON.stringify(r1) + errs(w.rows) + JSON.stringify(w.audits), "render failure");

  const w2 = world({ mailPlan: () => new Error(`socket closed talking to ${LEAKY.addr} password=${LEAKY.pass}`) });
  w2.add("a", { customerEmail: LEAKY.addr });
  const r2 = await runSend(REQ(), w2.ctx(), w2.deps);
  assert.equal(r2.results[0].outcome, "UNKNOWN");
  assertClean(JSON.stringify(r2) + errs(w2.rows) + JSON.stringify(w2.audits), "adapter throw");

  const w3 = world({ issueThrows: false });
  w3.add("n", { invoiceId: null, invoiceNumber: null, customerEmail: LEAKY.addr });
  w3.deps.issueInvoice = async () => { throw new Error(`cannot issue for ${LEAKY.addr}`); };
  const r3 = await runSend(REQ({ ids: ["n"] }), w3.ctx(), w3.deps);
  assert.equal(r3.results[0].code, "ISSUE_FAILED");
  assertClean(JSON.stringify(r3) + JSON.stringify(w3.audits), "issue failure");
});

test("privacy: a provider code that is not a plain identifier is never stored or returned as a code", async () => {
  const w = world({ mailPlan: () => ({ outcome: "TEMPORARY", provider: "smtp", code: LEAKY.addr, message: "x" }) });
  w.add("a", { customerEmail: LEAKY.addr });
  const r = await runSend(REQ(), w.ctx(), w.deps);
  assert.equal(r.results[0].code, "ERROR");
  assert.equal(w.rows[0].errorCode, "ERROR");
  assertClean(JSON.stringify(r) + errs(w.rows) + JSON.stringify(w.audits), "code");
});

test("privacy: rows written by an EARLIER version that still hold an address are cleaned on every read path", async () => {
  const w = world();
  w.add("a", { customerEmail: LEAKY.addr });
  const legacyRow = { id: "old", batchId: "b0", invoiceId: "inv-a", orderId: "a", invoiceNumber: "INV-a", orderNumber: "BK-a", channel: "EMAIL", recipient: LEAKY.addr, dedupeKey: sendKey("inv-a", LEAKY.addr), status: "FAILED", attempts: 1, providerId: "smtp", providerMessageId: null, errorCode: "ECONNREFUSED", errorMessage: leakyMessage, requestedById: "u1", requestId: "x", createdAt: new Date(w.now), updatedAt: new Date(w.now), lastAttemptAt: new Date(w.now), sentAt: null };
  assertClean(buildDeliveryReportCsv([legacyRow]), "legacy delivery CSV");
  assertClean(JSON.stringify(latestPerInvoice([legacyRow], w.now)), "legacy status");
  // a concurrent-request race that surfaces such a row as the result of THIS call
  w.insertHook = () => w.rows.push({ ...legacyRow, dedupeKey: sendKey("inv-a", LEAKY.addr.toLowerCase()) });
  const r = await runSend(REQ(), w.ctx(), w.deps);
  assert.equal(r.results[0].outcome, "FAILED");
  assertClean(JSON.stringify(r), "race result");
  // and a normal retry of that row overwrites the stored text with a clean one
  w.rows.length = 0;
  w.rows.push({ ...legacyRow, dedupeKey: sendKey("inv-a", LEAKY.addr.toLowerCase()) });
  w.mailPlan = () => ({ outcome: "TEMPORARY", code: "ECONNREFUSED", message: leakyMessage });
  await runSend(REQ({ intent: "RETRY", requestId: "req-00000009" }), w.ctx(), w.deps);
  assertClean(errs(w.rows), "retried row");
});

test("privacy: every API path that returns a delivery error is redacted in code (service + controller wiring)", async () => {
  const { readFileSync } = await import("node:fs");
  const svc = readFileSync(new URL("./invoice-send.service.ts", import.meta.url), "utf8");
  const ctl = readFileSync(new URL("./invoice-send.controller.ts", import.meta.url), "utf8");
  const core = readFileSync(new URL("./invoice-send.core.ts", import.meta.url), "utf8");
  // the provider text is redacted where it enters (adapter) and where it is persisted (finish) and where it leaves (status, batch, CSVs)
  assert.match(svc, /message: redactErrorText\(r\.message, secrets\)/);
  assert.match(svc, /errorMessage: d\.errorMessage \? redactErrorText\(d\.errorMessage\) : null/);
  assert.match(core, /patch\.errorMessage = patch\.errorMessage \? redactErrorText\(patch\.errorMessage\) : null/);
  assert.match(core, /errorMessage: d\.errorMessage \? redactErrorText\(d\.errorMessage\) : null/);
  assert.match(core, /d\.errorMessage \? redactErrorText\(d\.errorMessage\) : d\.errorMessage/);
  // no place returns a raw stored errorMessage
  for (const [name, src] of [["service", svc], ["controller", ctl]]) {
    const lines = src.split("\n").filter((l) => /errorMessage/.test(l) && !/^\s*(\/\/|\*)/.test(l));
    for (const l of lines) assert.match(l, /redactErrorText/, `${name}: ${l.trim()}`);
  }
  // no logger line includes a message or an address
  const logs = (svc + core).match(/(?:this\.logger|deps\.log\?)\.?(?:log|warn|error)?\([^;]*;/gs) || [];
  for (const l of logs) assert.ok(!/\.message|customerEmail|recipient|\.to\b/.test(l), `log line leaks: ${l.slice(0, 80)}`);
});
