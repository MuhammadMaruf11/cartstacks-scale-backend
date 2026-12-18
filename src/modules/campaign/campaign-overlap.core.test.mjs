// PHASE 06C backend tests (node:test, native type stripping). Run: npm run test:campaign-overlap   (Node 22+, no database, no Nest)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { overlapsOf } from "./campaign-overlap.core.ts";

const NOW = new Date("2026-12-03T10:00:00.000Z");
const d = (s) => new Date(s);
const c = (id, from, to, over = {}) => ({ id, name: `Camp ${id}`, isActive: true, startsAt: d(from), endsAt: d(to), ...over });
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("[overlap] two switched-on campaigns with intersecting windows overlap each other", () => {
  const a = c("a", "2026-12-01", "2026-12-10"), b = c("b", "2026-12-05", "2026-12-15");
  assert.deepEqual(overlapsOf(a, [a, b], NOW), [{ id: "b", name: "Camp b" }]);
  assert.deepEqual(overlapsOf(b, [a, b], NOW), [{ id: "a", name: "Camp a" }]);
});
test("[overlap] a campaign never overlaps itself", () => {
  const a = c("a", "2026-12-01", "2026-12-10");
  assert.deepEqual(overlapsOf(a, [a], NOW), []);
});
test("[overlap] back-to-back windows (end == next start) do not overlap", () => {
  const a = c("a", "2026-12-01", "2026-12-10"), b = c("b", "2026-12-10", "2026-12-20");
  assert.deepEqual(overlapsOf(a, [a, b], NOW), []);
});
test("[overlap] disjoint windows do not overlap; a contained window does", () => {
  const a = c("a", "2026-12-01", "2026-12-31");
  assert.deepEqual(overlapsOf(a, [c("x", "2027-02-01", "2027-02-10")], NOW), []);
  assert.deepEqual(overlapsOf(a, [c("in", "2026-12-10", "2026-12-12")], NOW).map((o) => o.id), ["in"]);
});
test("[overlap] inactive campaigns are ignored on both sides", () => {
  const a = c("a", "2026-12-01", "2026-12-10"), off = c("off", "2026-12-05", "2026-12-15", { isActive: false });
  assert.deepEqual(overlapsOf(a, [a, off], NOW), []);
  assert.deepEqual(overlapsOf(off, [a, off], NOW), []);
});
test("[overlap] already-expired campaigns are ignored on both sides", () => {
  const old = c("old", "2026-11-01", "2026-11-20"), a = c("a", "2026-11-10", "2026-12-20");
  assert.deepEqual(overlapsOf(a, [old, a], NOW), []);
  assert.deepEqual(overlapsOf(old, [old, a], NOW), []);
});
test("[overlap] upcoming campaigns count (a future clash is worth warning about)", () => {
  const a = c("a", "2026-12-20", "2026-12-30"), b = c("b", "2026-12-25", "2027-01-05");
  assert.deepEqual(overlapsOf(a, [a, b], NOW).map((o) => o.id), ["b"]);
});
test("[overlap] several overlaps come back in start order (stable)", () => {
  const t = c("t", "2026-12-01", "2026-12-31");
  const r = overlapsOf(t, [c("z", "2026-12-20", "2026-12-25"), c("m", "2026-12-05", "2026-12-08"), c("t", "2026-12-01", "2026-12-31")], NOW);
  assert.deepEqual(r.map((o) => o.id), ["m", "z"]);
});
test("[overlap] returns only id + name (no dates or other fields leak into the list payload)", () => {
  const a = c("a", "2026-12-01", "2026-12-10"), b = c("b", "2026-12-05", "2026-12-15");
  assert.deepEqual(Object.keys(overlapsOf(a, [b], NOW)[0]).sort(), ["id", "name"]);
});

// ---- wiring (source-level; no Nest / DB here)
const service = read("./campaign.service.ts");
test("[wiring] list + detail carry `overlaps`; the candidate query is read-only and limited to switched-on, not-ended campaigns", () => {
  assert.match(service, /overlaps: overlapsOf\(c, windows\)/);
  assert.match(service, /overlaps: overlapsOf\(campaign, await this\.overlapCandidates\(\)\)/);
  const i = service.indexOf("private overlapCandidates()");
  const body = service.slice(i, service.indexOf("// Public: the single campaign", i));
  assert.match(body, /where: \{ isActive: true, endsAt: \{ gte: new Date\(\) \} \}/);
  assert.ok(!/\.(create|update|upsert|delete|deleteMany|createMany|updateMany)\(/.test(body));
});
test("[wiring] overlap is advisory: create/update still never throw for an overlap", () => {
  assert.ok(!/Overlap|overlap/.test(service.slice(service.indexOf("async create("), service.indexOf("async findAll("))));
  assert.ok(!/(Conflict|BadRequest)Exception[^;]*overlap/i.test(service));
});
test("[wiring] the 06A filter definition and export path are untouched", () => {
  assert.match(service, /buildCampaignWhere\(normalizeCampaignFilters\(filters\)/);
  assert.match(service, /const where = this\.listWhere\(params\);/);
  const core = read("./campaign-overlap.core.ts");
  assert.ok(!/@nestjs|@prisma|PrismaService/.test(core.replace(/\/\/.*$/gm, "")));
});
