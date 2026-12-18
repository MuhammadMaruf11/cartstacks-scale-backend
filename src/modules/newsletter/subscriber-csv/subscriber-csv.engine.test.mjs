// PHASE 12B backend tests (node:test, type-stripping; same style as the Phase 11 order "pure" tests).
// Run: npm run test:newsletter-csv        (Node 22+, no database, no Nest)
// The engine is exercised against an in-memory database that enforces the same unique rules as Postgres and mimics
// the REAL NewsletterService.updateContact consent-reset rule, so a planning mistake would show up as lost consent.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { freshConsentRequired } from "../consent.policy.ts";
import {
  EXPORT_COLUMNS, TEMPLATE_COLUMNS, REFERENCE_COLUMNS, CSV_MAX_ROWS, CSV_MAX_BYTES, SUBSCRIBER_CSV_COLUMNS, parseSubscriberCsv,
  parseRow, planOne, planRows, buildSampleRows, sampleCsv, templateCsv, contactToRecord, exportHeaderChunk, exportRecordLine,
  errorReportCsv, previewSummary, resultSummary, fieldGuide, assertSubscriberCsvUpload as assertCsvUpload, CsvInputError, exportFileName,
} from "./subscriber-csv.util.ts";
import { buildPlan, executeRows, runBatch, BatchStateError, ContactConflictError, finalStatus } from "./subscriber-csv.engine.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const read = (p) => readFileSync(join(root, p), "utf8");
const buf = (s) => Buffer.from(s, "utf8");
const parse = (text) => parseSubscriberCsv(buf(text));
const csv = (...lines) => lines.join("\r\n") + "\r\n";

// ------------------------------------------------------------------------------------------------ in-memory database
let seq = 0;
function makeDb(seed = []) {
  const contacts = new Map();
  const calls = { create: 0, update: 0, find: 0, other: [] };
  const mk = (o) => ({
    id: o.id ?? `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`, email: null, extraEmails: [], name: null, phone: null,
    source: "signup", consentStatus: "NONE", consentAt: null, consentSource: null, consentNote: null, consentTextVersion: null,
    consentRecordedById: null, withdrawnAt: null, createdAt: new Date("2026-10-01T00:00:00Z"), ...o,
  });
  seed.forEach((s) => { const c = mk(s); contacts.set(c.id, c); });
  const addrs = (c) => [c.email, ...c.extraEmails].filter(Boolean).map((e) => e.toLowerCase());
  const ports = {
    async find(emails, phones) {
      calls.find++;
      const cs = [...contacts.values()].filter((c) => addrs(c).some((a) => emails.includes(a)));
      const byPhone = [...contacts.values()].filter((c) => c.phone && phones.includes(c.phone));
      return { contacts: [...new Map([...cs, ...byPhone].map((c) => [c.id, c])).values()].map((c) => ({ ...c })) };
    },
    async create({ email, name, phone }) {
      calls.create++;
      await Promise.resolve();
      if ([...contacts.values()].some((c) => (email && addrs(c).includes(email)) || (phone && c.phone === phone))) throw new ContactConflictError();
      const c = mk({ email, name, phone, source: "import" }); // what NewsletterService.createContact(…, { source: "import" }) stores: NO consent
      contacts.set(c.id, c);
      return { id: c.id };
    },
    async update(existing, change) {
      calls.update++;
      const c = contacts.get(existing.id);
      const next = { name: change.name ?? c.name, phone: change.phone ?? c.phone };
      // the real updateContact: a NEW number never inherits consent
      if (freshConsentRequired(c, { email: c.email, extraEmails: c.extraEmails, phone: next.phone })) {
        Object.assign(c, { consentStatus: "NONE", consentAt: null, consentSource: "address_changed", consentNote: "reset", consentTextVersion: null });
      }
      Object.assign(c, next);
    },
  };
  return { contacts, ports, calls, byEmail: (e) => [...contacts.values()].find((c) => addrs(c).includes(e)) };
}

function makeStore(rows, status = "PREVIEWED") {
  const b = { id: "b1", status, rows, lockedAt: null, lease: null, finishes: 0 };
  return {
    b,
    async get() { return { id: b.id, status: b.status, rows: structuredClone(b.rows), lockedAt: b.lockedAt }; },
    async claim(id, from, lease, staleBefore) {
      const ok = from.includes(b.status) || (b.status === "PROCESSING" && b.lockedAt && b.lockedAt < staleBefore);
      if (!ok) return null;
      b.status = "PROCESSING"; b.lockedAt = lease; b.lease = lease;
      return { id: b.id, status: b.status, rows: structuredClone(b.rows), lockedAt: lease };
    },
    async progress(id, lease, rows) { if (b.lease !== lease) return false; b.rows = structuredClone(rows); return true; },
    async finish(id, lease, status, rows) { if (b.lease !== lease) return false; b.status = status; b.rows = structuredClone(rows); b.lockedAt = null; b.finishes++; return true; },
  };
}

const plan = async (text, db = makeDb()) => ({ db, rows: await buildPlan(parseSubscriberCsv(buf(text)).rows.map(parseRow), db.ports) });
const OPTED = { id: "11111111-1111-4111-8111-111111111111", email: "ana@example.com", name: "Ana", phone: "8801711111111", source: "signup", consentStatus: "OPTED_IN", consentAt: new Date("2026-09-01T10:00:00Z"), consentSource: "signup_form", consentNote: "n", consentTextVersion: "signup-v1" };

// ================================================================================================ matching
test("new subscriber → CREATE, stored WITHOUT consent, source import, no evidence", async () => {
  const { db, rows } = await plan(csv("email,name,phone", "New.Person@Example.com,New Person,01712345678"));
  assert.deepEqual([rows[0].action, rows[0].status], ["CREATE", "VALID"]);
  await executeRows(rows, db.ports, async () => true);
  const c = db.byEmail("new.person@example.com");
  assert.equal(c.consentStatus, "NONE");
  assert.equal(c.consentAt, null); assert.equal(c.consentSource, null); assert.equal(c.consentNote, null); assert.equal(c.consentTextVersion, null);
  assert.equal(c.source, "import"); assert.equal(c.phone, "8801712345678");
});

test("existing email → UPDATE name; email is normalised (case, spaces) before matching; no second contact", async () => {
  const db = makeDb([{ ...OPTED, consentStatus: "NONE", consentAt: null, consentSource: null }]);
  const { rows } = await plan(csv("email,name", "  ANA@Example.COM ,Ana Renamed"), db);
  assert.deepEqual([rows[0].action, rows[0].changes], ["UPDATE", ["name"]]);
  const done = await executeRows(rows, db.ports, async () => true);
  assert.equal(done[0].outcome, "UPDATED");
  assert.equal(db.contacts.size, 1);
  assert.equal(db.byEmail("ana@example.com").name, "Ana Renamed");
});

test("an additional (extra) address matches the contact and is flagged", async () => {
  const db = makeDb([{ ...OPTED, extraEmails: ["ana.work@example.com"] }]);
  const { rows } = await plan(csv("email,name", "ana.work@example.com,Ana W"), db);
  assert.equal(rows[0].action, "UPDATE");
  assert.ok(rows[0].warnings.some((w) => /additional email/.test(w)));
  assert.equal(db.contacts.size, 1);
});

test("same email twice in one file: first row wins, later rows are DUPLICATE and never imported", async () => {
  const { db, rows } = await plan(csv("email,name", "dup@example.com,First", "DUP@example.com,Second", "other@example.com,Other"));
  assert.deepEqual(rows.map((r) => r.status), ["VALID", "DUPLICATE", "VALID"]);
  assert.match(rows[1].errors[0], /row 2/);
  await executeRows(rows, db.ports, async () => true);
  assert.equal(db.contacts.size, 2);
  assert.equal(db.byEmail("dup@example.com").name, "First");
});

test("same phone on two rows with different emails: second row is rejected", async () => {
  const { rows } = await plan(csv("email,phone", "a@example.com,01712345678", "b@example.com,+880 1712-345678"));
  assert.deepEqual(rows.map((r) => r.status), ["VALID", "INVALID"]);
});

test("a phone that belongs to ANOTHER contact is an error; the same contact's own phone is fine", async () => {
  const db = makeDb([{ ...OPTED }, { id: "22222222-2222-4222-8222-222222222222", email: "bob@example.com", phone: "8801722222222" }]);
  const bad = (await plan(csv("email,phone", "bob@example.com,01711111111"), db)).rows;
  assert.equal(bad[0].status, "INVALID");
  assert.match(bad[0].errors[0], /different contact/);
  const own = (await plan(csv("email,phone", "ana@example.com,01711111111"), db)).rows;
  assert.equal(own[0].status, "UNCHANGED");
});

test("unchanged rows are SKIP (no change) and write nothing", async () => {
  const db = makeDb([{ ...OPTED }]);
  const { rows } = await plan(csv("email,name,phone", "ana@example.com,Ana,01711111111"), db);
  assert.deepEqual([rows[0].action, rows[0].status], ["SKIP", "UNCHANGED"]);
  await executeRows(rows, db.ports, async () => true);
  assert.equal(db.calls.update, 0); assert.equal(db.calls.create, 0);
});

// ================================================================================================ consent safety
test("CONSENT: a CSV with consentStatus=OPTED_IN never opts a NEW contact in (and says so)", async () => {
  const { db, rows } = await plan(csv("email,consentStatus,consentAt,consentSource,consentNote", "x@example.com,OPTED_IN,2026-01-01T00:00:00Z,signup_form,they agreed"));
  assert.equal(rows[0].action, "CREATE");
  assert.ok(rows[0].warnings.some((w) => /created WITHOUT marketing consent/.test(w)));
  assert.ok(rows[0].warnings.some((w) => /evidence/.test(w)));
  assert.equal(rows[0].safetySkipped, true);
  await executeRows(rows, db.ports, async () => true);
  const c = db.byEmail("x@example.com");
  assert.equal(c.consentStatus, "NONE"); assert.equal(c.consentAt, null); assert.equal(c.consentSource, null); assert.equal(c.consentNote, null);
});

test("CONSENT: a file without any consent column never creates consent", async () => {
  const { db, rows } = await plan(csv("email", "plain@example.com"));
  await executeRows(rows, db.ports, async () => true);
  assert.equal(db.byEmail("plain@example.com").consentStatus, "NONE");
});

test("CONSENT: blank consent cells change nothing for an existing OPTED_IN contact", async () => {
  const db = makeDb([{ ...OPTED }]);
  const before = structuredClone(db.byEmail("ana@example.com"));
  const { rows } = await plan(csv("email,name,consentStatus,consentAt,consentSource,consentNote,consentTextVersion,withdrawnAt", "ana@example.com,Ana B,,,,,,"), db);
  assert.equal(rows[0].warnings.length, 0);
  await executeRows(rows, db.ports, async () => true);
  const after = db.byEmail("ana@example.com");
  assert.equal(after.name, "Ana B");
  for (const k of ["consentStatus", "consentAt", "consentSource", "consentNote", "consentTextVersion", "consentRecordedById", "withdrawnAt"]) assert.deepEqual(after[k], before[k], k);
});

test("CONSENT: profile update keeps OPTED_IN evidence; a phone CHANGE on an opted-in contact is refused (policy), name still updates", async () => {
  const db = makeDb([{ ...OPTED }]);
  const { rows } = await plan(csv("email,name,phone", "ana@example.com,Ana New,01799999999"), db);
  assert.deepEqual(rows[0].changes, ["name"]);
  assert.ok(rows[0].warnings.some((w) => /Phone number was NOT changed/.test(w)));
  assert.equal(rows[0].safetySkipped, true);
  await executeRows(rows, db.ports, async () => true);
  const c = db.byEmail("ana@example.com");
  assert.equal(c.name, "Ana New"); assert.equal(c.phone, "8801711111111");
  assert.equal(c.consentStatus, "OPTED_IN"); assert.equal(c.consentSource, "signup_form"); assert.equal(c.consentTextVersion, "signup-v1");
  assert.ok(c.consentAt instanceof Date);
});

test("CONSENT: adding a phone to an opted-in contact with no phone is refused too (consent was for the email)", async () => {
  const db = makeDb([{ ...OPTED, phone: null }]);
  const { rows } = await plan(csv("email,phone", "ana@example.com,01799999999"), db);
  assert.equal(rows[0].status, "UNCHANGED");
  assert.equal(rows[0].safetySkipped, true);
});

test("CONSENT: WITHDRAWN / unsubscribed contact is not re-opted-in by OPTED_IN in the file", async () => {
  const db = makeDb([{ ...OPTED, consentStatus: "WITHDRAWN", withdrawnAt: new Date("2026-10-10T00:00:00Z") }]);
  const { rows } = await plan(csv("email,name,consentStatus", "ana@example.com,Ana Z,opted-in"), db);
  assert.ok(rows[0].warnings.some((w) => /NOT changed/.test(w) && /re-consent/.test(w)));
  await executeRows(rows, db.ports, async () => true);
  const c = db.byEmail("ana@example.com");
  assert.equal(c.consentStatus, "WITHDRAWN"); assert.ok(c.withdrawnAt);
});

test("CONSENT: NONE contact is not promoted by OPTED_IN in the file", async () => {
  const db = makeDb([{ id: "33333333-3333-4333-8333-333333333333", email: "n@example.com", name: "N" }]);
  const { rows } = await plan(csv("email,consentStatus", "n@example.com,OPTED_IN"), db);
  assert.equal(rows[0].status, "UNCHANGED");
  assert.equal(rows[0].safetySkipped, true);
  await executeRows(rows, db.ports, async () => true);
  assert.equal(db.byEmail("n@example.com").consentStatus, "NONE");
});

test("CONSENT: an OPTED_OUT-style value from another tool is an error, not silently mapped", async () => {
  const { rows } = await plan(csv("email,consentStatus", "a@example.com,UNSUBSCRIBED", "b@example.com,subscribed", "c@example.com,opted_in"));
  assert.deepEqual(rows.map((r) => r.status), ["INVALID", "INVALID", "VALID"]);
  assert.match(rows[0].errors[0], /Allowed values: NONE, OPTED_IN, WITHDRAWN/);
  assert.equal(previewSummary(rows).invalidStatusValues, 2);
});

test("CONSENT: the importer has no code path that writes consent fields or sends messages (static)", () => {
  const dir = new URL(".", import.meta.url).pathname;
  for (const f of ["subscriber-csv.util.ts", "subscriber-csv.engine.ts", "subscriber-csv.service.ts", "subscriber-csv.controller.ts"]) {
    const src = readFileSync(join(dir, f), "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(src, /consentStatus\s*:\s*['"]OPTED_IN/, `${f} must never set OPTED_IN`);
    assert.doesNotMatch(src, /recordConsent|confirmLegacySignups|withdrawContact|suppressOne|marketingSuppression\.(update|upsert|delete|create)/, `${f} must not touch consent/suppression`);
    assert.doesNotMatch(src, /MessagingService|NewsletterDispatcher|EmailService|sendMail|sendEmail|campaign\.create|newsletterCampaign|messaging\.|dispatcher\./i, `${f} must not send or start campaigns`);
    assert.doesNotMatch(src, /subscriber\.(delete|deleteMany)|\.deleteContact\(/, `${f} must never delete subscribers`);
  }
});

// ================================================================================================ concurrency / idempotency
test("CONCURRENT: two confirms of the same batch process it once (atomic claim) and the second reports the result", async () => {
  const { db, rows } = await plan(csv("email,name", "a@example.com,A", "b@example.com,B"));
  const store = makeStore(rows);
  const [r1, r2] = await Promise.all([runBatch(store, db.ports, "b1", "confirm"), runBatch(store, db.ports, "b1", "confirm").catch((e) => e)]);
  assert.equal(db.contacts.size, 2);
  assert.equal(db.calls.create, 2);
  assert.equal(store.b.finishes, 1);
  assert.ok(r1.alreadyProcessed === false || r2.alreadyProcessed === true || r2 instanceof BatchStateError);
});

test("IDEMPOTENT: confirming a finished batch again returns the stored result and writes nothing", async () => {
  const { db, rows } = await plan(csv("email", "a@example.com"));
  const store = makeStore(rows);
  const first = await runBatch(store, db.ports, "b1", "confirm");
  const writes = db.calls.create + db.calls.update;
  const again = await runBatch(store, db.ports, "b1", "confirm");
  assert.equal(first.alreadyProcessed, false); assert.equal(again.alreadyProcessed, true);
  assert.equal(db.calls.create + db.calls.update, writes);
  assert.deepEqual(again.summary, first.summary);
});

test("CONCURRENT: two DIFFERENT batches with the same new email never create two contacts", async () => {
  const csvText = csv("email,name", "race@example.com,Racer");
  const db = makeDb();
  const p1 = (await plan(csvText, db)).rows;
  const p2 = (await plan(csvText, db)).rows; // both previewed before either was confirmed: both say CREATE
  assert.equal(p1[0].action, "CREATE"); assert.equal(p2[0].action, "CREATE");
  const s1 = makeStore(p1), s2 = makeStore(p2);
  await Promise.all([runBatch(s1, db.ports, "b1", "confirm"), runBatch(s2, db.ports, "b1", "confirm")]);
  assert.equal([...db.contacts.values()].filter((c) => c.email === "race@example.com").length, 1);
  assert.equal(s1.b.status, "COMPLETED"); assert.equal(s2.b.status, "COMPLETED");
  const outcomes = [s1.b.rows[0].outcome, s2.b.rows[0].outcome].sort();
  assert.deepEqual(outcomes, ["CREATED", "UNCHANGED"]);
});

test("a unique-conflict mid-write re-plans against the new state instead of failing or duplicating", async () => {
  const db = makeDb();
  const { rows } = await plan(csv("email,name", "late@example.com,Late"), db);
  // somebody signs up between the preview and the confirm, with the same email
  db.contacts.set("x", { id: "x", email: "late@example.com", extraEmails: [], name: null, phone: null, source: "signup", consentStatus: "OPTED_IN", consentAt: new Date(), consentSource: "signup_form" });
  const done = await executeRows(rows, db.ports, async () => true);
  assert.equal(done[0].outcome, "UPDATED");
  assert.equal(db.contacts.size, 1);
  assert.equal(db.contacts.get("x").consentStatus, "OPTED_IN");
  assert.equal(db.contacts.get("x").name, "Late");
});

test("PARTIAL FAILURE: failed rows are reported (never full success), others are kept, and RETRY only re-runs the failed ones", async () => {
  const { db, rows } = await plan(csv("email,name", "ok1@example.com,One", "flaky@example.com,Two", "ok2@example.com,Three", "bad,", ""));
  let failOnce = true;
  const flaky = { ...db.ports, async create(i) { if (i.email === "flaky@example.com" && failOnce) { failOnce = false; throw new Error("connection reset (secret detail)"); } return db.ports.create(i); }, onError() {} };
  const store = makeStore(rows);
  const r1 = await runBatch(store, flaky, "b1", "confirm");
  assert.equal(r1.status, "COMPLETED_WITH_ERRORS");
  assert.equal(r1.summary.created, 2); assert.equal(r1.summary.failed, 1);
  const failed = r1.rows.find((r) => r.email === "flaky@example.com");
  assert.equal(failed.outcome, "FAILED");
  assert.doesNotMatch(failed.failure, /secret|connection reset/, "internal error text must not leak");
  assert.equal(failed.name, "Two", "failed rows keep their values so they can be retried");
  assert.equal(r1.rows.find((r) => r.email === "ok1@example.com").name, null, "finished rows are scrubbed of name/phone");
  const createsBefore = db.calls.create;
  const r2 = await runBatch(store, flaky, "b1", "retry");
  assert.equal(db.calls.create - createsBefore, 1, "only the failed row is retried");
  assert.equal(r2.summary.created, 3); assert.equal(r2.summary.failed, 0);
  assert.equal(db.contacts.size, 3);
  await assert.rejects(runBatch(store, flaky, "b1", "retry"), (e) => e instanceof BatchStateError && e.code === "NOTHING_TO_RETRY");
});

test("never claims full success when rows were rejected: invalid/duplicate rows → COMPLETED_WITH_ERRORS", async () => {
  const { db, rows } = await plan(csv("email", "good@example.com", "not-an-email", "good@example.com"));
  const r = await runBatch(makeStore(rows), db.ports, "b1", "confirm");
  assert.equal(r.status, "COMPLETED_WITH_ERRORS");
  assert.equal(r.summary.created, 1); assert.equal(r.summary.invalid, 1); assert.equal(r.summary.duplicates, 1);
  assert.equal(finalStatus([{ status: "VALID", outcome: "CREATED" }]), "COMPLETED");
});

test("a stale PROCESSING lease can be taken over; a fresh one cannot", async () => {
  const { db, rows } = await plan(csv("email", "a@example.com"));
  const store = makeStore(rows);
  store.b.status = "PROCESSING"; store.b.lockedAt = new Date(Date.now() - 60_000); store.b.lease = store.b.lockedAt;
  await assert.rejects(runBatch(store, db.ports, "b1", "confirm"), (e) => e.code === "RUNNING");
  store.b.lockedAt = new Date(Date.now() - 10 * 60_000); store.b.lease = store.b.lockedAt;
  const r = await runBatch(store, db.ports, "b1", "confirm");
  assert.equal(r.summary.created, 1);
});

test("a lost lease stops processing", async () => {
  const { db, rows } = await plan(csv("email", "a@example.com", "b@example.com"));
  await assert.rejects(executeRows(rows, db.ports, async () => false, 1), (e) => e.code === "LEASE_LOST");
  assert.equal(db.calls.create, 1);
});

test("a discarded batch can never be confirmed; unknown id is NOT_FOUND", async () => {
  const { db, rows } = await plan(csv("email", "a@example.com"));
  const store = makeStore(rows, "DISCARDED");
  await assert.rejects(runBatch(store, db.ports, "b1", "confirm"), (e) => e.code === "DISCARDED");
  const none = { ...store, async get() { return null; } };
  await assert.rejects(runBatch(none, db.ports, "zz", "confirm"), (e) => e.code === "NOT_FOUND");
});

test("the database changed after the preview: a row that became invalid FAILS visibly, it is never force-written", async () => {
  const db = makeDb();
  const { rows } = await plan(csv("email,phone", "p@example.com,01712345678"), db);
  db.contacts.set("o", { id: "o", email: "other@example.com", extraEmails: [], phone: "8801712345678", consentStatus: "NONE" });
  const done = await executeRows(rows, db.ports, async () => true);
  assert.equal(done[0].outcome, "FAILED"); assert.match(done[0].failure, /No longer valid/);
  assert.equal(db.contacts.size, 1);
});

test("an import with 5 × the batch size rows processes every row exactly once", async () => {
  const lines = Array.from({ length: 12 }, (_, i) => `u${i}@example.com,User ${i}`);
  const { db, rows } = await plan(csv("email,name", ...lines));
  let beats = 0;
  const done = await executeRows(rows, db.ports, async () => { beats++; return true; }, 5);
  assert.equal(done.filter((r) => r.outcome === "CREATED").length, 12);
  assert.equal(beats, 3); assert.equal(db.contacts.size, 12);
});

// ================================================================================================ csv functionality
test("TEMPLATE is the import header; EXPORT header is every column; both are BOM-prefixed and parse", () => {
  assert.equal(templateCsv(), "﻿email,name,phone\r\n");
  assert.deepEqual(TEMPLATE_COLUMNS, ["email", "name", "phone"]);
  assert.deepEqual(EXPORT_COLUMNS, SUBSCRIBER_CSV_COLUMNS.map((c) => c.name));
  assert.ok(exportHeaderChunk().startsWith("﻿email,name,phone,subscriberId"));
  assert.throws(() => parse(templateCsv()), (e) => e instanceof CsvInputError && e.code === "NO_ROWS");
});

test("SAMPLE passes the SAME real pipeline as an upload: every row is a valid CREATE with no warnings", async () => {
  const db = makeDb();
  const sample = sampleCsv(buildSampleRows({ emailTaken: (e) => !!db.byEmail(e), phoneTaken: () => false }));
  assert.ok(sample.startsWith("﻿"));
  const { rows } = await plan(sample, db);
  assert.equal(rows.length, 5);
  for (const r of rows) { assert.deepEqual([r.action, r.status, r.errors.length, r.warnings.length], ["CREATE", "VALID", 0, 0], r.rawEmail); }
  const done = await executeRows(rows, db.ports, async () => true);
  assert.ok(done.every((r) => r.outcome === "CREATED"));
  assert.ok([...db.contacts.values()].every((c) => c.consentStatus === "NONE"));
  assert.equal(db.byEmail("sample.subscriber2@example.com").name, 'Rahman, Karim "Kal"'); // comma + quotes survived
  assert.equal(db.byEmail("sample.subscriber3@example.com").name, "মীনা আক্তার");
  const phoneOnly = [...db.contacts.values()].find((c) => c.name === "Phone Only Contact");
  assert.equal(phoneOnly.email, null); assert.match(phoneOnly.phone, /^8801712/); assert.equal(phoneOnly.consentStatus, "NONE");
});

test("SAMPLE avoids addresses and phones that already exist", async () => {
  const db = makeDb([{ email: "sample.subscriber1@example.com", phone: "8801712000011" }]);
  const rows = buildSampleRows({ emailTaken: (e) => !!db.byEmail(e), phoneTaken: (p) => [...db.contacts.values()].some((c) => c.phone === p) });
  assert.ok(!rows.some((r) => r.email === "sample.subscriber1@example.com"));
  const planned = (await plan(sampleCsv(rows), db)).rows;
  assert.ok(planned.every((r) => r.status === "VALID" && r.action === "CREATE"));
});

test("ROUND TRIP: export → upload the export unchanged → every row is SKIP/no change, consent identical, zero warnings", async () => {
  const seed = [
    { ...OPTED, name: "Ana, \"The Boss\"", extraEmails: ["ana.work@example.com"] },
    { id: "44444444-4444-4444-8444-444444444444", email: "wd@example.com", name: "Wd", phone: "8801733333333", consentStatus: "WITHDRAWN", withdrawnAt: new Date("2026-10-10T00:00:00Z"), consentSource: "signup_form" },
    { id: "55555555-5555-4555-8555-555555555555", email: "none@example.com", name: null, phone: null },
    { id: "66666666-6666-4666-8666-666666666666", email: "+tag@example.com", name: "Plus", consentNote: "=1+1 evidence" },
  ];
  const db = makeDb(seed);
  const before = structuredClone([...db.contacts.values()]);
  const text = exportHeaderChunk() + [...db.contacts.values()].map((c) => exportRecordLine(contactToRecord(c, c.id === "44444444-4444-4444-8444-444444444444"))).join("");
  const parsed = parse(text);
  assert.deepEqual(parsed.unknownColumns, []);
  const { rows } = await plan(text, db);
  for (const r of rows) assert.deepEqual([r.status, r.warnings.length, r.errors.length], ["UNCHANGED", 0, 0], r.rawEmail);
  await executeRows(rows, db.ports, async () => true);
  assert.deepEqual([...db.contacts.values()], before);
  assert.equal(db.calls.update + db.calls.create, 0);
});

test("ROUND TRIP: editing only a name in the export updates just that name and nothing about consent", async () => {
  const db = makeDb([{ ...OPTED }]);
  const rec = contactToRecord(db.byEmail("ana@example.com"), false);
  rec.name = "Ana Edited";
  const text = exportHeaderChunk() + exportRecordLine(rec);
  const { rows } = await plan(text, db);
  assert.deepEqual(rows[0].changes, ["name"]);
  await executeRows(rows, db.ports, async () => true);
  const c = db.byEmail("ana@example.com");
  assert.equal(c.name, "Ana Edited"); assert.equal(c.consentStatus, "OPTED_IN"); assert.equal(c.consentSource, "signup_form");
});

test("ROUND TRIP: an exported file whose consentStatus was hand-edited to OPTED_IN does not change consent", async () => {
  const db = makeDb([{ id: "55555555-5555-4555-8555-555555555555", email: "none@example.com", name: "N" }]);
  const rec = contactToRecord(db.byEmail("none@example.com"), false);
  rec.consentStatus = "OPTED_IN"; rec.consentAt = "2026-11-01T00:00:00.000Z"; rec.consentSource = "signup_form";
  const { rows } = await plan(exportHeaderChunk() + exportRecordLine(rec), db);
  assert.equal(rows[0].safetySkipped, true);
  await executeRows(rows, db.ports, async () => true);
  assert.equal(db.byEmail("none@example.com").consentStatus, "NONE");
});

test("EXPORT excludes internal / secret fields and exposes only the documented columns", () => {
  const rec = contactToRecord({ id: "i", email: "a@b.co", extraEmails: [], name: "N", phone: null, source: "admin", consentStatus: "OPTED_IN", consentAt: null, consentSource: null, consentNote: null, consentTextVersion: null, withdrawnAt: null, createdAt: new Date(0), consentRecordedById: "SECRET-USER-ID", emailError: "smtp secret" }, false);
  assert.deepEqual(Object.keys(rec), [...EXPORT_COLUMNS]);
  assert.ok(!JSON.stringify(rec).includes("SECRET"));
  assert.ok(!JSON.stringify(rec).includes("smtp"));
});

test("FORMULA INJECTION: export guards every dangerous cell; import removes the guard and never keeps a leading formula char", async () => {
  const line = exportRecordLine(contactToRecord({ id: "i", email: "x@example.com", extraEmails: [], name: "=HYPERLINK(\"http://evil\")", phone: null, source: "@src", consentStatus: "NONE", consentAt: null, consentSource: "-cmd", consentNote: "+SUM(A1)", consentTextVersion: null, withdrawnAt: null, createdAt: new Date(0) }, false));
  assert.match(line, /'=HYPERLINK/); assert.match(line, /'@src/); assert.match(line, /'-cmd/); assert.match(line, /'\+SUM/);
  const { rows } = await plan(csv("email,name", "i@example.com,=2+3+cmd|' /C calc'!A0", "j@example.com,@SUM(1)", "k@example.com,\u0009=x"));
  assert.ok(rows.every((r) => !/^[=+\-@\t\r]/.test(r.name ?? "")), JSON.stringify(rows.map((r) => r.name)));
  const k = await plan(csv("email,name", "l@example.com,\"'=cmd\""));
  assert.equal(k.rows[0].name, "cmd"); // apostrophe guard removed, then the formula character stripped
});

test("UTF-8 BOM is accepted on upload; UTF-16 and binary are refused", () => {
  assert.equal(parse("﻿email,name\r\na@example.com,মীনা\r\n").rows[0].cells.name, "মীনা");
  assert.throws(() => parseSubscriberCsv(Buffer.from([0xff, 0xfe, 0x65, 0x00])), (e) => e.code === "ENCODING");
  assert.throws(() => parseSubscriberCsv(Buffer.from([0x50, 0x4b, 0x00, 0x04])), (e) => e.code === "BINARY");
  assert.throws(() => parseSubscriberCsv(Buffer.from([0xc3, 0x28])), (e) => e.code === "ENCODING");
});

test("CSV escaping: commas, quotes and newlines in names round-trip through export and import", async () => {
  const name = 'Smith, "Jo"\nSecond line';
  const text = exportHeaderChunk() + exportRecordLine(contactToRecord({ id: "77777777-7777-4777-8777-777777777777", email: "q@example.com", extraEmails: [], name, phone: null, source: "admin", consentStatus: "NONE", consentAt: null, consentSource: null, consentNote: null, consentTextVersion: null, withdrawnAt: null, createdAt: new Date(0) }, false));
  assert.match(text, /"Smith, ""Jo""\nSecond line"/);
  assert.equal(parse(text).rows[0].cells.name, name);
});

test("COLUMNS: missing email column / no rows / duplicate header / wrong delimiter / ragged rows are clear file errors", () => {
  assert.throws(() => parse(csv("name,favourite", "A,blue")), (e) => e.code === "NO_IDENTIFIER_COLUMN");
  assert.doesNotThrow(() => parse(csv("name,phone", "A,01712345678")), "a phone column alone is enough");
  assert.throws(() => parse(csv("email;name", "a@b.co;A")), (e) => e.code === "DELIMITER");
  assert.throws(() => parse(csv("email,EMAIL", "a@b.co,a@b.co")), (e) => e.code === "DUPLICATE_HEADER");
  assert.throws(() => parse(csv("email,name", "a@b.co")), (e) => e.code === "MALFORMED");
});

test("COLUMNS: unknown columns are reported and ignored; header matching is case-insensitive; email column alone is enough", async () => {
  const p = parse(csv(" Email ,NAME,favourite_colour", "a@example.com,A,blue"));
  assert.deepEqual(p.unknownColumns, ["favourite_colour"]);
  assert.equal(p.rows[0].cells.email, "a@example.com");
  const { rows } = await plan(csv("email", "only@example.com"));
  assert.equal(rows[0].action, "CREATE");
});

test("BLANK cells never overwrite: blank name / phone keep the stored values", async () => {
  const db = makeDb([{ ...OPTED }]);
  const { rows } = await plan(csv("email,name,phone", "ana@example.com,,"), db);
  assert.equal(rows[0].status, "UNCHANGED");
  assert.equal(rows[0].name, null);
});

test("[clear] and unusable names are errors, not silent changes", async () => {
  const { rows } = await plan(csv("email,name,phone", "a@example.com,[clear],", "b@example.com,,[clear]", "c@example.com,===,", "d@example.com," + "x".repeat(121) + ","));
  assert.ok(rows.every((r) => r.status === "INVALID"), JSON.stringify(rows.map((r) => r.errors)));
});

test("VALIDATION: invalid email / missing email / invalid phone are INVALID with exact messages; nothing invalid is imported", async () => {
  const { db, rows } = await plan(csv("email,phone", "bad@@x,", ",", "ok@example.com,12", "fine@example.com,01712345678"));
  assert.deepEqual(rows.map((r) => r.status), ["INVALID", "INVALID", "INVALID", "VALID"]);
  assert.match(rows[0].errors[0], /not a valid email address/);
  assert.match(rows[1].errors[0], /Provide an email address or a phone number/);
  assert.match(rows[2].errors[0], /not a valid phone number/);
  await executeRows(rows, db.ports, async () => true);
  assert.deepEqual([...db.contacts.values()].map((c) => c.email), ["fine@example.com"]);
  const s = previewSummary(rows);
  assert.equal(s.invalidEmails, 1); assert.equal(s.missingIdentifier, 1); assert.equal(s.invalidRows, 3); assert.equal(s.validRows, 1);
});

test("subscriberId safety check: a row whose id belongs to another contact is rejected; an unknown id on a new email is only a warning", async () => {
  const db = makeDb([{ ...OPTED }]);
  const other = "99999999-9999-4999-8999-999999999999";
  const { rows } = await plan(csv("email,subscriberId", `ana@example.com,${other}`, `new@example.com,${other}`, "x@example.com,not-a-uuid"), db);
  assert.equal(rows[0].status, "INVALID");
  assert.equal(rows[1].status, "VALID"); assert.ok(rows[1].warnings.some((w) => /subscriberId was ignored/.test(w)));
  assert.equal(rows[2].status, "INVALID");
});

test("PREVIEW counts, CREATE/UPDATE/SKIP breakdown and consent warnings add up", async () => {
  const db = makeDb([{ ...OPTED }, { id: "55555555-5555-4555-8555-555555555555", email: "none@example.com", name: "Old" }]);
  const { rows } = await plan(csv("email,name,consentStatus",
    "new1@example.com,N1,OPTED_IN", "new2@example.com,N2,", "none@example.com,Renamed,", "ana@example.com,Ana,", "bad,,", "new1@example.com,Again,", "ana2@example.com,X,bogus"), db);
  const s = previewSummary(rows);
  assert.deepEqual({ t: s.totalRows, v: s.validRows, i: s.invalidRows, d: s.duplicateRows, n: s.newSubscribers, u: s.toUpdate, un: s.unchanged, w: s.consentWarnings, safe: s.skippedForSafety, optedIn: s.willBeOptedIn },
    { t: 7, v: 3, i: 2, d: 1, n: 2, u: 1, un: 1, w: 1, safe: 1, optedIn: 0 });
  assert.equal(s.invalidStatusValues, 1);
  assert.deepEqual(rows.map((r) => r.action), ["CREATE", "CREATE", "UPDATE", "SKIP", "SKIP", "SKIP", "SKIP"]);
});

test("ERROR REPORT: row number, email, action, exact error; formula-guarded; BOM; only problem rows", async () => {
  const { rows } = await plan(csv("email,name", "good@example.com,G", "=cmd@example.com,X", "bad,", "good@example.com,again"));
  const report = errorReportCsv(rows);
  assert.ok(report.startsWith("﻿row,email,phone,action,status,outcome,errors,warnings\r\n"));
  assert.match(report, /\r\n4,bad,,SKIP,INVALID/);
  assert.match(report, /Duplicate email: the same address appears on row 2/);
  assert.ok(!/\r\n2,good@example.com/.test(report), "the clean first row is not in the report");
  const guard = errorReportCsv([{ ...rows[0], line: 9, rawEmail: "=EVIL()", errors: ["x"] }]);
  assert.match(guard, /'=EVIL\(\)/);
});

test("LIMITS: too many rows / oversize / wrong extension / empty are refused before any processing", () => {
  const big = "email\r\n" + Array.from({ length: CSV_MAX_ROWS + 1 }, (_, i) => `u${i}@example.com`).join("\r\n");
  assert.throws(() => parse(big), (e) => e.code === "TOO_MANY_ROWS");
  assert.throws(() => assertCsvUpload({ buffer: Buffer.alloc(CSV_MAX_BYTES + 1, 97), originalname: "a.csv" }), (e) => e.code === "TOO_LARGE");
  assert.throws(() => assertCsvUpload({ buffer: buf("email"), originalname: "a.xlsx" }), (e) => e.code === "BAD_TYPE");
  assert.throws(() => assertCsvUpload({ buffer: Buffer.alloc(0), originalname: "a.csv" }), (e) => e.code === "EMPTY");
  assert.throws(() => assertCsvUpload(undefined), (e) => e.code === "NO_FILE");
  assert.equal(assertCsvUpload({ buffer: buf("email"), originalname: "../../etc/passwd.csv", mimetype: "text/csv" }).length, 5);
});

test("FIELD GUIDE is generated from the registry and states the consent rules", () => {
  const g = fieldGuide();
  assert.deepEqual(g.columns.map((c) => c.name), [...EXPORT_COLUMNS]);
  assert.deepEqual(g.consentStatuses, ["NONE", "OPTED_IN", "WITHDRAWN"]);
  const consent = g.rules.consent.join(" ");
  assert.match(consent, /DOES NOT GIVE MARKETING CONSENT/);
  assert.match(consent, /never written/);
  assert.match(consent, /sends no email/);
  assert.equal(g.columns.find((c) => c.name === "email").required, "either");
  assert.equal(g.columns.find((c) => c.name === "phone").required, "either");
  assert.match(g.rules.matching.join(" "), /phone-only/);
  for (const c of REFERENCE_COLUMNS) assert.equal(g.columns.find((x) => x.name === c).kind, "reference");
  assert.match(exportFileName(new Date("2026-11-24T06:31:00Z")), /^cartstacks-scale-newsletter-subscribers-20261124-0631\.csv$/);
});

test("result summary never reports opt-ins", async () => {
  const { db, rows } = await plan(csv("email,consentStatus", "a@example.com,OPTED_IN"));
  const done = await executeRows(rows, db.ports, async () => true);
  assert.equal(resultSummary(done).optedIn, 0);
  assert.equal(previewSummary(rows).willBeOptedIn, 0);
});

// ================================================================================================ phone-only contacts (audit fix 1)
const PH = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", email: null, name: "Phone Person", phone: "8801755555555", source: "admin", consentStatus: "OPTED_IN", consentAt: new Date("2026-09-05T00:00:00Z"), consentSource: "admin_manual", consentNote: "asked in shop" };

test("PHONE-ONLY: export → import of a phone-only contact is SKIP/no change, consent untouched, no write", async () => {
  const db = makeDb([{ ...PH }, { ...OPTED }]);
  const before = structuredClone([...db.contacts.values()]);
  const text = exportHeaderChunk() + [...db.contacts.values()].map((c) => exportRecordLine(contactToRecord(c, false))).join("");
  assert.match(text, /\r\n,Phone Person,8801755555555,aaaaaaaa/);
  const { rows } = await plan(text, db);
  for (const r of rows) assert.deepEqual([r.status, r.errors.length, r.warnings.length], ["UNCHANGED", 0, 0], r.rawPhone || r.rawEmail);
  await executeRows(rows, db.ports, async () => true);
  assert.deepEqual([...db.contacts.values()], before);
  assert.equal(db.calls.update + db.calls.create, 0);
});

test("PHONE-ONLY: a blank email with a phone number UPDATES the one matching contact (name only), consent preserved", async () => {
  const db = makeDb([{ ...PH }]);
  const { rows } = await plan(csv("email,name,phone", ",New Name,+880 1755-555555"), db);
  assert.deepEqual([rows[0].action, rows[0].changes, rows[0].matchedId], ["UPDATE", ["name"], PH.id]);
  const done = await executeRows(rows, db.ports, async () => true);
  assert.equal(done[0].outcome, "UPDATED");
  const c = db.contacts.get(PH.id);
  assert.equal(c.name, "New Name"); assert.equal(c.email, null);
  assert.equal(c.consentStatus, "OPTED_IN"); assert.equal(c.consentSource, "admin_manual"); assert.equal(c.consentNote, "asked in shop");
  assert.equal(db.contacts.size, 1);
});

test("PHONE-ONLY: a phone with no match CREATES a phone-only contact WITHOUT consent (source import)", async () => {
  const { db, rows } = await plan(csv("email,name,phone", ",Walk In,01712345678"));
  assert.deepEqual([rows[0].action, rows[0].status], ["CREATE", "VALID"]);
  await executeRows(rows, db.ports, async () => true);
  const c = [...db.contacts.values()][0];
  assert.equal(c.email, null); assert.equal(c.phone, "8801712345678"); assert.equal(c.source, "import");
  assert.equal(c.consentStatus, "NONE"); assert.equal(c.consentAt, null); assert.equal(c.consentNote, null);
  assert.equal(previewSummary(rows).phoneOnlyRows, 1);
});

test("PHONE-ONLY: a file with only a phone column works; consentStatus=OPTED_IN in it still never opts in", async () => {
  const { db, rows } = await plan(csv("phone,consentStatus", "01712345678,OPTED_IN"));
  assert.equal(rows[0].action, "CREATE"); assert.ok(rows[0].warnings.some((w) => /WITHOUT marketing consent/.test(w)));
  await executeRows(rows, db.ports, async () => true);
  assert.equal([...db.contacts.values()][0].consentStatus, "NONE");
});

test("PHONE-ONLY: duplicate phone-only rows in one file → first wins, later row is DUPLICATE and not imported", async () => {
  const { db, rows } = await plan(csv("email,name,phone", ",A,01712345678", ",B,+8801712345678", ",C,01799999999"));
  assert.deepEqual(rows.map((r) => r.status), ["VALID", "DUPLICATE", "VALID"]);
  assert.match(rows[1].errors[0], /Duplicate phone number.*row 2/);
  await executeRows(rows, db.ports, async () => true);
  assert.equal(db.contacts.size, 2);
  assert.equal([...db.contacts.values()].find((c) => c.phone === "8801712345678").name, "A");
  assert.equal(previewSummary(rows).duplicateRows, 1);
});

test("PHONE-ONLY: a phone shared by several existing contacts is AMBIGUOUS and rejected (nothing written)", async () => {
  const db = makeDb([{ ...PH }, { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", email: "twin@example.com", phone: "8801755555555" }]);
  const { rows } = await plan(csv("email,name,phone", ",X,01755555555"), db);
  assert.equal(rows[0].status, "INVALID"); assert.match(rows[0].errors[0], /more than one existing contact.*ambiguous/);
  const done = await executeRows(rows, db.ports, async () => true);
  assert.equal(done[0].outcome, undefined);
  assert.equal(db.calls.update + db.calls.create, 0);
});

test("neither email nor phone → rejected, with exact message; invalid phone-only row rejected", async () => {
  const { rows } = await plan(csv("email,name,phone", ",Nobody,", ",Bad,12"));
  assert.deepEqual(rows.map((r) => r.status), ["INVALID", "INVALID"]);
  assert.match(rows[0].errors[0], /Provide an email address or a phone number/);
  assert.match(rows[1].errors[0], /not a valid phone number/);
  assert.equal(previewSummary(rows).missingIdentifier, 1);
});

test("EMAIL matching is unchanged: email stays the identifier even when the row also has a phone", async () => {
  const db = makeDb([{ ...OPTED }]);
  const { rows } = await plan(csv("email,name,phone", "ANA@example.com,Ana Z,01711111111", "new@example.com,N,"), db);
  assert.deepEqual(rows.map((r) => [r.action, r.matchedId]), [["UPDATE", OPTED.id], ["CREATE", null]]);
});

test("CROSS-CONTACT: email matches one contact but the phone belongs to another → rejected (both directions), nothing written", async () => {
  const db = makeDb([{ ...OPTED }, { ...PH }]);
  const a = (await plan(csv("email,phone", "ana@example.com,01755555555"), db)).rows[0];
  assert.equal(a.status, "INVALID"); assert.match(a.errors[0], /different contact/);
  const b = (await plan(csv("email,phone", "brand-new@example.com,01755555555"), db)).rows[0];
  assert.equal(b.status, "INVALID"); assert.match(b.errors[0], /different contact/);
  await executeRows([a, b], db.ports, async () => true);
  assert.equal(db.calls.update + db.calls.create, 0);
});

test("an email row and a phone-only row naming the same new phone in one file: the second is rejected, never two contacts", async () => {
  const { db, rows } = await plan(csv("email,name,phone", "a@example.com,A,01712345678", ",B,01712345678"));
  assert.deepEqual(rows.map((r) => r.status), ["VALID", "DUPLICATE"]);
  await executeRows(rows, db.ports, async () => true);
  assert.equal(db.contacts.size, 1);
});

test("CONCURRENT: two imports creating the same NEW phone-only contact end with ONE contact (conflict re-plans to no change)", async () => {
  const text = csv("email,name,phone", ",Racer,01712345678");
  const db = makeDb();
  const p1 = (await plan(text, db)).rows, p2 = (await plan(text, db)).rows;
  const s1 = makeStore(p1), s2 = makeStore(p2);
  await Promise.all([runBatch(s1, db.ports, "b1", "confirm"), runBatch(s2, db.ports, "b1", "confirm")]);
  assert.equal(db.contacts.size, 1);
  assert.deepEqual([s1.b.rows[0].outcome, s2.b.rows[0].outcome].sort(), ["CREATED", "UNCHANGED"]);
});

test("PHONE-ONLY: an UPDATE never changes consent/suppression state, even for a WITHDRAWN contact", async () => {
  const db = makeDb([{ ...PH, consentStatus: "WITHDRAWN", withdrawnAt: new Date("2026-10-01T00:00:00Z") }]);
  const { rows } = await plan(csv("email,name,phone,consentStatus", ",Renamed,01755555555,OPTED_IN"), db);
  await executeRows(rows, db.ports, async () => true);
  const c = db.contacts.get(PH.id);
  assert.equal(c.consentStatus, "WITHDRAWN"); assert.ok(c.withdrawnAt); assert.equal(c.name, "Renamed");
});

test("the service takes a per-phone advisory lock around every write that sets a phone (no DB unique on phone)", () => {
  const src = read("src/modules/newsletter/subscriber-csv/subscriber-csv.service.ts");
  assert.match(src, /pg_advisory_xact_lock/);
  assert.match(src, /withPhoneLock\(phone, \(\) =>\s*this\.newsletter\.createContact/);
  assert.match(src, /withPhoneLock\(change\.phone \?\? null/);
});

// ================================================================================================ Quick Import consent permission (audit fix 2)
import { assertQuickImportConsentAllowed, quickImportWantsConsent, QuickImportConsentForbiddenError } from "../quick-import-consent.util.ts";

const grants = (...keys) => async (_u, k) => keys.includes(k);
const denied = (e) => e instanceof QuickImportConsentForbiddenError;

test("QUICK IMPORT: without consent.confirmed, manage_contacts alone is enough (no consent permission needed)", async () => {
  for (const c of [undefined, null, {}, { confirmed: false }, { confirmed: false, note: "x" }]) await assert.doesNotReject(assertQuickImportConsentAllowed(c, "u1", grants()));
  assert.equal(quickImportWantsConsent({ confirmed: false }), false);
});

test("QUICK IMPORT: consent.confirmed=true is DENIED without newsletter.manage_consent (even with manage_contacts / import_contacts)", async () => {
  await assert.rejects(assertQuickImportConsentAllowed({ confirmed: true, note: "Expo sheet 2026" }, "u1", grants("newsletter.manage_contacts", "newsletter.import_contacts")), denied);
  await assert.rejects(assertQuickImportConsentAllowed({ confirmed: true }, "u1", grants()), denied);
});

test("QUICK IMPORT: consent.confirmed=true is allowed with newsletter.manage_consent; a missing user id is denied", async () => {
  await assert.doesNotReject(assertQuickImportConsentAllowed({ confirmed: true, note: "Expo sheet 2026" }, "u1", grants("newsletter.manage_consent")));
  await assert.rejects(assertQuickImportConsentAllowed({ confirmed: true }, undefined, grants("newsletter.manage_consent")), denied);
});

test("QUICK IMPORT: truthy-but-not-true values (\"true\", 1) are not treated as consent by the permission check (the DTO rejects them as non-boolean)", () => {
  assert.equal(quickImportWantsConsent({ confirmed: "true" }), false);
  assert.match(read("src/modules/newsletter/dto/create-newsletter-campaign.dto.ts"), /class ImportConsentDto \{\s*@IsBoolean\(\)\s*confirmed/);
});

test("QUICK IMPORT: BOTH preview and commit call the check BEFORE the service; the service keeps its note validation", () => {
  const c = read("src/modules/newsletter/newsletter.controller.ts");
  for (const [route, call] of [["previewImport", "this.service.previewImport("], ["commitImport", "this.service.commitImport("]]) {
    const i = c.indexOf(`async ${route}(`);
    assert.ok(i > 0, route);
    const body = c.slice(i, c.indexOf("\n  }", i));
    assert.ok(body.includes("await this.assertImportConsentAllowed(dto.consent, adminId)"), `${route} checks the consent permission`);
    assert.ok(body.indexOf("assertImportConsentAllowed") < body.indexOf(call), `${route} checks before it calls the service`);
    assert.match(body, /@CurrentUser\('id'\)|adminId/);
  }
  assert.match(c, /@Post\('import\/preview'\)\s*@RequirePermissions\('newsletter\.manage_contacts'\)/);
  assert.match(c, /@Post\('import\/commit'\)\s*@RequirePermissions\('newsletter\.manage_contacts'\)/);
  assert.match(c, /permissions\.userHasPermission\(u, k\)/);
  const svc = read("src/modules/newsletter/newsletter.service.ts");
  assert.match(svc, /at least 10 characters/);
});

test("QUICK IMPORT: the new server-side CSV importer still has no consent path (unchanged by this fix)", () => {
  const u = read("src/modules/newsletter/subscriber-csv/subscriber-csv.engine.ts") + read("src/modules/newsletter/subscriber-csv/subscriber-csv.service.ts");
  assert.doesNotMatch(u.replace(/\/\/.*$/gm, ""), /marketingConsent\s*:\s*true|import_confirmed|confirmLegacy/);
});

// ================================================================================================ RBAC + migration (static contract)
const KEYS = ["newsletter.import_contacts", "newsletter.export_contacts"];

function routes(src) {
  const lines = src.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*@(Get|Post|Patch|Put|Delete)\(([^)]*)\)/);
    if (!m) continue;
    let start = i; while (start > 0 && /^\s*@/.test(lines[start - 1])) start--;
    let end = i; while (end + 1 < lines.length && /^\s*@/.test(lines[end + 1])) end++;
    const own = lines.slice(start, end + 1).join("\n");
    out.push({ route: `${m[1]} ${m[2]}`, all: [...own.matchAll(/@RequireAllPermissions\(([^)]*)\)/g)].flatMap((x) => [...x[1].matchAll(/'([^']+)'/g)].map((y) => y[1])), any: [...own.matchAll(/@RequirePermissions\(([^)]*)\)/g)].flatMap((x) => [...x[1].matchAll(/'([^']+)'/g)].map((y) => y[1])) });
  }
  return out;
}

test("RBAC: every subscriber-csv route needs a permission; import routes need import AND manage_contacts; export needs export AND manage_contacts", () => {
  const src = read("src/modules/newsletter/subscriber-csv/subscriber-csv.controller.ts");
  const rs = routes(src);
  assert.ok(rs.length >= 10, `routes found: ${rs.length}`);
  for (const r of rs) assert.ok(r.all.length + r.any.length > 0, `${r.route} has no permission`);
  const by = (route) => rs.find((r) => r.route === route);
  assert.deepEqual(by("Post 'export'").all, ["newsletter.export_contacts", "newsletter.manage_contacts"]);
  for (const route of ["Get 'template'", "Get 'sample'", "Post 'preview'", "Post 'imports/:id/confirm'", "Post 'imports/:id/retry'", "Post 'imports/:id/discard'", "Get 'imports'", "Get 'imports/:id'", "Get 'imports/:id/error-report.csv'"]) {
    assert.deepEqual(by(route)?.all, ["newsletter.import_contacts", "newsletter.manage_contacts"], route);
  }
  assert.deepEqual(by("Get 'field-guide'").any, ["newsletter.import_contacts", "newsletter.export_contacts"]);
  assert.ok(src.includes("@Roles(Role.SUPER_ADMIN, Role.ADMIN)"));
  assert.ok(!src.includes("@Public"));
});

test("RBAC: catalog, migration and default roles agree; Staff is not widened; migration is additive", () => {
  const cat = read("src/modules/rbac/permission-catalog.ts");
  const dir = readdirSync(join(root, "prisma/migrations")).find((d) => d.endsWith("_newsletter_subscriber_csv"));
  assert.ok(dir, "migration folder exists");
  const sql = read(`prisma/migrations/${dir}/migration.sql`);
  for (const k of KEYS) { assert.ok(cat.includes(`key: '${k}'`), k); assert.ok(sql.includes(`'${k}'`), k); }
  assert.match(sql, /IN \('super-admin', 'admin'\)/);
  assert.ok(sql.includes('ON CONFLICT ("key") DO NOTHING') && sql.includes('ON CONFLICT ("roleId", "permissionId") DO NOTHING'));
  const code = sql.replace(/--.*$/gm, "").replace(/'[^']*'/g, "''");
  assert.doesNotMatch(code, /\b(DROP|TRUNCATE|DELETE\s+FROM|UPDATE)\b/i);
  assert.doesNotMatch(code, /ALTER\s+TABLE\s+"(?!subscriber_import_batches)/i, "no existing table is altered");
  assert.doesNotMatch(code, /"subscribers"/, "the subscribers table is not touched");
  const staff = cat.slice(cat.indexOf("staff: ["));
  for (const k of KEYS) assert.ok(!staff.includes(k), `staff must not get ${k}`);
});

test("module wiring: controller + service are registered in NewsletterModule; route prefix does not collide with contacts/:id", () => {
  const mod = read("src/modules/newsletter/newsletter.module.ts");
  assert.match(mod, /SubscriberCsvController/); assert.match(mod, /SubscriberCsvService/);
  assert.match(read("src/modules/newsletter/subscriber-csv/subscriber-csv.controller.ts"), /@Controller\('newsletter\/subscriber-csv'\)/);
});
