// PHASE 06A backend tests (node:test, native type stripping; same style as the other `*.core.test.mjs` suites).
// Run: npm run test:campaign-export        (Node 22+, no database, no Nest)
// The export flow is run against an in-memory "database" whose `where` evaluator understands exactly the clauses the
// real filter builds, so a filter that selects the wrong campaigns shows up as a wrong row, not just a wrong object.
import test from "node:test";
import assert from "node:assert/strict";
import {
  CAMPAIGN_EXPORT_COLUMNS, CAMPAIGN_EXPORT_HEADER, CAMPAIGN_EXPORT_MAX_ROWS, CAMPAIGN_EXPORT_SELECT, CAMPAIGN_STATUSES,
  CampaignExportError, buildCampaignWhere, campaignExportFileName, campaignsToCsv, deriveCampaignStatus,
  normalizeCampaignFilters, runCampaignExport,
} from "./campaign-export.core.ts";

const NOW = new Date("2026-12-03T10:00:00.000Z");
const d = (s) => new Date(s);
let n = 0;
const camp = (over = {}) => ({
  id: `c${String(++n).padStart(3, "0")}`, name: `Campaign ${n}`, banner: null,
  startsAt: d("2026-12-01T00:00:00Z"), endsAt: d("2026-12-10T00:00:00Z"), isActive: true,
  createdAt: d("2026-11-20T08:30:00Z"), updatedAt: d("2026-11-25T09:45:00Z"), _count: { products: 3 }, ...over,
});

// ------------------------------------------------------------ in-memory port (evaluates the where the filter builds)
function matches(c, where) {
  for (const [k, v] of Object.entries(where)) {
    if (k === "name") {
      assert.equal(v.mode, "insensitive");
      if (!c.name.toLowerCase().includes(v.contains.toLowerCase())) return false;
    } else if (k === "isActive") {
      if (c.isActive !== v) return false;
    } else if (k === "startsAt" || k === "endsAt") {
      for (const [op, val] of Object.entries(v)) {
        const x = c[k];
        if (op === "gt" && !(x > val)) return false;
        if (op === "gte" && !(x >= val)) return false;
        if (op === "lt" && !(x < val)) return false;
        if (op === "lte" && !(x <= val)) return false;
      }
    } else assert.fail(`unexpected where key ${k}`);
  }
  return true;
}
function makePort(all) {
  const calls = { count: [], findMany: [] };
  const port = {
    async count(args) { calls.count.push(args); return all.filter((c) => matches(c, args.where)).length; },
    async findMany(args) {
      calls.findMany.push(args);
      const rows = all.filter((c) => matches(c, args.where));
      rows.sort((a, b) => b.startsAt - a.startsAt || a.id.localeCompare(b.id));
      return rows.slice(0, args.take);
    },
  };
  return { port, calls };
}

// BOM-less text of a CSV string + a small RFC-4180 reader to prove the output round-trips.
function parseCsv(text) {
  assert.equal(text.charCodeAt(0), 0xfeff, "starts with a UTF-8 BOM");
  const s = text.slice(1);
  const rows = []; let row = []; let cur = ""; let q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; continue; }
    if (c === '"') q = true;
    else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\r" && s[i + 1] === "\n") { row.push(cur); rows.push(row); row = []; cur = ""; i++; }
    else cur += c;
  }
  assert.equal(cur, "", "file ends with CRLF");
  assert.equal(row.length, 0);
  return rows;
}

// ---------------------------------------------------------------------------------------------------- headers
test("[headers] exact header row, in order, using only fields the Campaign model really has", () => {
  assert.deepEqual([...CAMPAIGN_EXPORT_HEADER], [
    "Campaign ID", "Campaign Name", "Status", "Is Active", "Starts At (UTC)", "Ends At (UTC)", "Products Count", "Banner",
    "Created At (UTC)", "Updated At (UTC)",
  ]);
  const rows = parseCsv(campaignsToCsv([camp()], NOW));
  assert.deepEqual(rows[0], [...CAMPAIGN_EXPORT_HEADER]);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].length, CAMPAIGN_EXPORT_HEADER.length);
  // nothing invented: the model has no type / audience / target field, so no such column
  assert.ok(!CAMPAIGN_EXPORT_HEADER.some((h) => /type|audience|target|segment/i.test(h)));
});

test("[headers] values: derived status, ISO UTC dates, product count, booleans, empty banner", () => {
  const rows = parseCsv(campaignsToCsv([camp({ id: "abc", name: "Winter Sale", banner: "https://img.test/b.webp", _count: { products: 7 } })], NOW));
  assert.deepEqual(rows[1], [
    "abc", "Winter Sale", "Active", "true", "2026-12-01T00:00:00.000Z", "2026-12-10T00:00:00.000Z", "7",
    "https://img.test/b.webp", "2026-11-20T08:30:00.000Z", "2026-11-25T09:45:00.000Z",
  ]);
  const noBanner = parseCsv(campaignsToCsv([camp({ banner: null, _count: undefined, isActive: false })], NOW))[1];
  assert.equal(noBanner[3], "false");
  assert.equal(noBanner[6], "0", "a missing count is 0, not blank");
  assert.equal(noBanner[7], "", "a missing banner is an empty cell, not the text 'null'");
});

test("[headers] file starts with the UTF-8 BOM and every line ends CRLF", () => {
  const csv = campaignsToCsv([camp(), camp()], NOW);
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.equal(Buffer.from(csv, "utf8").subarray(0, 3).toString("hex"), "efbbbf");
  assert.ok(csv.endsWith("\r\n"));
  assert.equal(csv.split("\r\n").length, 4); // header + 2 rows + trailing empty
});

// ---------------------------------------------------------------------------------------------------- escaping
test("[escaping] commas, quotes, CR / LF in a name stay inside ONE cell and round-trip exactly", () => {
  const names = ['Eid, "Mega" Sale', "line1\nline2", "cr\r\nlf", 'only "quotes"', "a,b,c", " padded "];
  const parsed = parseCsv(campaignsToCsv(names.map((name) => camp({ name })), NOW));
  assert.equal(parsed.length, names.length + 1);
  names.forEach((name, i) => assert.equal(parsed[i + 1][1], name));
  assert.ok(campaignsToCsv([camp({ name: 'Eid, "Mega" Sale' })], NOW).includes('"Eid, ""Mega"" Sale"'));
});

test("[escaping] spreadsheet formulas are neutralised, ordinary text and Bangla are left untouched", () => {
  const parsed = parseCsv(campaignsToCsv([
    camp({ name: '=HYPERLINK("http://evil","x")' }), camp({ name: "+cmd" }), camp({ name: "-1+1" }), camp({ name: "@SUM(A1)" }),
    camp({ name: "Plain name" }), camp({ name: "ঈদ অফার" }),
  ], NOW));
  assert.equal(parsed[1][1], `'=HYPERLINK("http://evil","x")`);
  assert.equal(parsed[2][1], "'+cmd");
  assert.equal(parsed[3][1], "'-1+1");
  assert.equal(parsed[4][1], "'@SUM(A1)");
  assert.equal(parsed[5][1], "Plain name");
  assert.equal(parsed[6][1], "ঈদ অফার");
});

// ---------------------------------------------------------------------------------------------------- Bangla
test("[bangla] Bangla (and mixed / emoji) campaign names survive byte for byte through the UTF-8 encoding", () => {
  const names = ["ঈদ স্পেশাল অফার ২০২৬", "বৈশাখী মেলা, ছাড় ৫০%", 'পূজা "মহা" সেল', "Eid ঈদ 🎉 Sale"];
  const csv = campaignsToCsv(names.map((name) => camp({ name })), NOW);
  const bytes = Buffer.from(csv, "utf8");
  assert.equal(bytes.subarray(0, 3).toString("hex"), "efbbbf");
  // decode the BYTES the HTTP response would carry (TextDecoder keeps U+FEFF unless told otherwise)
  const decoded = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  assert.equal(decoded, csv);
  const parsed = parseCsv(decoded);
  names.forEach((name, i) => assert.equal(parsed[i + 1][1], name));
  assert.ok(!decoded.includes("\uFFFD"), "no replacement characters");
});

// ---------------------------------------------------------------------------------------------------- filters
test("[filters] normalize: trims, drops blanks / 'all', canonicalises status case, rejects the unusable", () => {
  assert.deepEqual(normalizeCampaignFilters(undefined), {});
  assert.deepEqual(normalizeCampaignFilters({ search: "   ", status: "" }), {});
  assert.deepEqual(normalizeCampaignFilters({ search: "  eid  ", status: "  ALL " }), { search: "eid" });
  assert.deepEqual(normalizeCampaignFilters({ status: "upcoming" }), { status: "Upcoming" });
  assert.deepEqual(normalizeCampaignFilters({ search: "x".repeat(500) }).search.length, 100);
  for (const bad of [{ status: "Archived" }, { status: ["Active", "Expired"] }, { search: ["a", "b"] }, { search: { $ne: 1 } }]) {
    assert.throws(() => normalizeCampaignFilters(bad), (e) => e instanceof CampaignExportError && e.code === "INVALID_FILTER");
  }
});

test("[filters] the status where-clause selects exactly the campaigns deriveCampaignStatus labels with that status", () => {
  const all = [
    camp({ name: "active" }),
    camp({ name: "active-edge-start", startsAt: NOW }),
    camp({ name: "active-edge-end", endsAt: NOW }),
    camp({ name: "upcoming", startsAt: d("2026-12-05T00:00:00Z"), endsAt: d("2026-12-09T00:00:00Z") }),
    camp({ name: "expired", startsAt: d("2026-11-01T00:00:00Z"), endsAt: d("2026-11-30T00:00:00Z") }),
    camp({ name: "inactive-live", isActive: false }),
    camp({ name: "inactive-expired", isActive: false, startsAt: d("2026-10-01T00:00:00Z"), endsAt: d("2026-10-02T00:00:00Z") }),
    camp({ name: "broken-dates", startsAt: d("2026-12-08T00:00:00Z"), endsAt: d("2026-12-02T00:00:00Z") }), // legacy end<start
  ];
  for (const status of CAMPAIGN_STATUSES) {
    const got = all.filter((c) => matches(c, buildCampaignWhere({ status }, NOW))).map((c) => c.name).sort();
    const want = all.filter((c) => deriveCampaignStatus(c, NOW) === status).map((c) => c.name).sort();
    assert.deepEqual(got, want, status);
  }
});

test("[filters] export honours search + status: only matching campaigns reach the file, search is case-insensitive", async () => {
  const all = [
    camp({ name: "Eid Mega Sale" }),
    camp({ name: "eid clearance", startsAt: d("2026-11-01T00:00:00Z"), endsAt: d("2026-11-30T00:00:00Z") }),
    camp({ name: "Winter Offer" }),
    camp({ name: "ঈদ অফার" }),
  ];
  const { port, calls } = makePort(all);

  const bySearch = parseCsv((await runCampaignExport(port, { search: "EID" }, NOW)).csv);
  assert.deepEqual(bySearch.slice(1).map((r) => r[1]).sort(), ["Eid Mega Sale", "eid clearance"]);

  const byStatus = parseCsv((await runCampaignExport(port, { status: "Expired" }, NOW)).csv);
  assert.deepEqual(byStatus.slice(1).map((r) => r[1]), ["eid clearance"]);

  const both = parseCsv((await runCampaignExport(port, { search: "eid", status: "active" }, NOW)).csv);
  assert.deepEqual(both.slice(1).map((r) => r[1]), ["Eid Mega Sale"]);

  const bangla = parseCsv((await runCampaignExport(port, { search: "ঈদ" }, NOW)).csv);
  assert.deepEqual(bangla.slice(1).map((r) => r[1]), ["ঈদ অফার"]);

  const everything = await runCampaignExport(port, {}, NOW);
  assert.equal(everything.rows, 4);

  // the SAME where is used for the count and for the read; list order = newest start first, id tie-break; capped read
  for (let i = 0; i < calls.count.length; i++) assert.deepEqual(calls.count[i].where, calls.findMany[i].where);
  assert.deepEqual(calls.findMany[0].orderBy, [{ startsAt: "desc" }, { id: "asc" }]);
  assert.equal(calls.findMany[0].take, CAMPAIGN_EXPORT_MAX_ROWS);
});

test("[filters] an invalid filter is refused before any query runs (never silently exports everything)", async () => {
  const { port, calls } = makePort([camp()]);
  await assert.rejects(runCampaignExport(port, { status: "bogus" }, NOW), (e) => e instanceof CampaignExportError && e.code === "INVALID_FILTER");
  await assert.rejects(runCampaignExport(port, { search: ["a", "b"] }, NOW), (e) => e.code === "INVALID_FILTER");
  assert.equal(calls.count.length + calls.findMany.length, 0);
});

// ---------------------------------------------------------------------------------------------------- empty / limits
test("[empty] no campaigns at all, or none matching the filter: a clear EMPTY error and NO file", async () => {
  const none = makePort([]);
  await assert.rejects(runCampaignExport(none.port, {}, NOW), (e) => e instanceof CampaignExportError && e.code === "EMPTY" && /no campaigns to export/i.test(e.message));
  assert.equal(none.calls.findMany.length, 0, "no read when the count is 0");

  const some = makePort([camp({ name: "Winter" })]);
  await assert.rejects(runCampaignExport(some.port, { search: "zzz" }, NOW), (e) => e.code === "EMPTY" && /current search/i.test(e.message));
  await assert.rejects(runCampaignExport(some.port, { status: "Upcoming" }, NOW), (e) => e.code === "EMPTY");
});

test("[empty] campaigns removed between the count and the read is still a clean EMPTY, not a header-only file", async () => {
  const racy = { count: async () => 2, findMany: async () => [] };
  await assert.rejects(runCampaignExport(racy, {}, NOW), (e) => e.code === "EMPTY");
});

test("[limits] more matches than the cap is refused, never truncated", async () => {
  const big = { count: async () => CAMPAIGN_EXPORT_MAX_ROWS + 1, findMany: async () => assert.fail("must not read") };
  await assert.rejects(runCampaignExport(big, {}, NOW), (e) => e.code === "TOO_MANY" && e.message.includes(String(CAMPAIGN_EXPORT_MAX_ROWS)));
});

test("[errors] a database failure is not swallowed or disguised as an empty export", async () => {
  const boom = { count: async () => { throw new Error("db down"); }, findMany: async () => [] };
  await assert.rejects(runCampaignExport(boom, {}, NOW), (e) => !(e instanceof CampaignExportError) && /db down/.test(e.message));
});

// ---------------------------------------------------------------------------------------------------- data safety
test("[safety] the query reads only campaign columns + the product COUNT — no customer, order or product rows", () => {
  assert.deepEqual(Object.keys(CAMPAIGN_EXPORT_SELECT).sort(), ["_count", "banner", "createdAt", "endsAt", "id", "isActive", "name", "startsAt", "updatedAt"]);
  assert.deepEqual(CAMPAIGN_EXPORT_SELECT._count, { select: { products: true } });
  const probe = camp({ customerEmail: "secret@x.test", orderItems: [{ id: "o1" }], products: [{ campaignPrice: 99 }] });
  const csv = campaignsToCsv([probe], NOW);
  assert.ok(!csv.includes("secret@x.test"), "stray fields on a row object are never written");
  assert.equal(parseCsv(csv)[1].length, CAMPAIGN_EXPORT_HEADER.length, "exactly the registered columns, nothing appended");
  assert.equal(CAMPAIGN_EXPORT_COLUMNS.length, 10);
});

test("[safety] file name: stable, timestamped, filesystem-safe", () => {
  assert.equal(campaignExportFileName(NOW), "cartstacks-scale-campaigns-export-20261203-1000.csv");
  assert.match(campaignExportFileName(), /^cartstacks-scale-campaigns-export-\d{8}-\d{4}\.csv$/);
});

test("[safety] one campaign row stays one CSV record even with an invalid date (blank, not a crash / 'Invalid Date')", () => {
  const parsed = parseCsv(campaignsToCsv([camp({ startsAt: new Date("nope") })], NOW));
  assert.equal(parsed[1][4], "");
});
