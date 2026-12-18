// PHASE 07C: stale cleanup, restore history accuracy, free-space checks. Run: npm run test:offloading-07c
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

register("data:text/javascript," + encodeURIComponent(
  "export async function resolve(s,c,n){try{return await n(s,c)}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e}}",
));
const { OffloadEngine } = await import("./offload.engine.ts");
const { LocalOffloadStorage } = await import("./offload.storage.ts");
const { makeBundle, makeFakeStore } = await import("./offload.fake-store.test-helper.mjs");

const NOW = new Date("2026-11-21T00:00:00.000Z");
const tmp = () => mkdtempSync(path.join(tmpdir(), "offload07c-"));
const ids = (n) => Array.from({ length: n }, (_, i) => `o-${i + 1}`);
const fileOf = (st, key) => path.join(st.root, ...key.split("/"));
const KEY = (code) => `2026/11/${code}.zip`;

function setup(n = 3, opts = {}) {
  const store = makeFakeStore(Array.from({ length: n }, (_, i) => makeBundle(i + 1)));
  const primary = new LocalOffloadStorage(tmp(), "primary storage");
  const secondary = new LocalOffloadStorage(tmp(), "secondary storage");
  const engine = new OffloadEngine({ store, storage: primary, secondary, now: () => NOW, ...opts });
  return { store, db: store.db, primary, secondary, engine };
}
const snap = (db) => JSON.stringify([...db.orders]);
const create = (engine, orderIds, offload = true) => engine.createPackage({ orderIds, offload, trigger: "MANUAL", actorId: "a" });
const OLD = new Date("2026-11-20T00:00:00.000Z"); // package createdAt in the fake DB
const CUTOFF = new Date("2026-11-20T12:00:00.000Z");

/** Inserts a package row directly + files in the chosen locations (simulates a crashed run). */
async function plant(ctx, { id, code, status, files = ["p", "s"], createdAt = OLD }) {
  const key = KEY(code);
  ctx.db.packages.set(id, { id, code, status, trigger: "AUTO", storageKey: key, sizeBytes: 1, sha256: "x", orderCount: 1, itemCount: 0, paymentCount: 0, eventCount: 0, dateFrom: null, dateTo: null, createdById: null, createdAt, finishedAt: null, verifiedAt: null, offloadedAt: null, error: null });
  if (files.includes("p")) await ctx.primary.put(key, Buffer.from("orphan-" + code));
  if (files.includes("s")) await ctx.secondary.put(key, Buffer.from("orphan-" + code));
  return key;
}

test("cleanup: stale BUILDING package -> FAILED and its files removed from BOTH locations; no order data touched", async () => {
  const ctx = setup();
  const key = await plant(ctx, { id: "p1", code: "OFF-20261120-AAAAAA", status: "BUILDING" });
  const before = snap(ctx.db);
  const r = await ctx.engine.cleanupStaleBuilding(CUTOFF);
  assert.equal(r.markedFailed, 1);
  assert.equal(r.filesRemoved, 2);
  assert.equal(ctx.db.packages.get("p1").status, "FAILED");
  assert.equal(ctx.db.packages.get("p1").storageKey, null);
  assert.equal(existsSync(fileOf(ctx.primary, key)), false);
  assert.equal(existsSync(fileOf(ctx.secondary, key)), false);
  assert.equal(snap(ctx.db), before);
});

test("cleanup: orphan from a one-sided failure (07B: primary kept after secondary failure) is removed; second pass is a no-op", async () => {
  const ctx = setup();
  ctx.secondary.put = async () => { throw new Error("secondary down"); };
  const r1 = await create(ctx.engine, ids(2));
  assert.equal(r1.status, "FAILED");
  const key = ctx.db.packages.get(r1.packageId).storageKey;
  assert.ok(existsSync(fileOf(ctx.primary, key)));
  const c = await ctx.engine.cleanupStaleBuilding(CUTOFF);
  assert.equal(c.filesRemoved, 1);
  assert.equal(existsSync(fileOf(ctx.primary, key)), false);
  const again = await ctx.engine.cleanupStaleBuilding(CUTOFF);
  assert.equal(again.filesRemoved, 0);
});

test("cleanup never deletes files of valid packages (EXPORTED / OFFLOADED), even when old", async () => {
  const ctx = setup();
  const off = await create(ctx.engine, ["o-1"]);
  const exp = await create(ctx.engine, ["o-2"], false);
  for (const r of [off, exp]) ctx.db.packages.get(r.packageId).createdAt = new Date("2020-01-01T00:00:00Z");
  const keys = [off, exp].map((r) => ctx.db.packages.get(r.packageId).storageKey);
  const c = await ctx.engine.cleanupStaleBuilding(CUTOFF);
  assert.equal(c.markedFailed, 0);
  assert.equal(c.filesRemoved, 0);
  for (const k of keys) { assert.ok(existsSync(fileOf(ctx.primary, k))); assert.ok(existsSync(fileOf(ctx.secondary, k))); }
});

test("active package protection: a BUILDING package that is being built by this process is not failed or cleaned", async () => {
  const ctx = setup();
  let release;
  const gate = new Promise((r) => { release = r; });
  const realPut = ctx.primary.put.bind(ctx.primary);
  ctx.primary.put = async (k, b) => { await gate; return realPut(k, b); };
  const running = create(ctx.engine, ids(2)); // blocked inside the build
  await new Promise((r) => setTimeout(r, 30));
  const [active] = [...ctx.db.packages.values()];
  assert.equal(active.status, "BUILDING");
  active.createdAt = new Date("2020-01-01T00:00:00Z"); // looks ancient
  const c = await ctx.engine.cleanupStaleBuilding(CUTOFF);
  assert.equal(c.markedFailed, 0);
  assert.equal(ctx.db.packages.get(active.id).status, "BUILDING");
  release();
  const res = await running;
  assert.equal(res.status, "OFFLOADED");
  assert.ok(existsSync(fileOf(ctx.primary, ctx.db.packages.get(active.id).storageKey)));
});

test("cleanup protects: recent BUILDING, FAILED package with offloaded entries, key shared with a valid package", async () => {
  const ctx = setup();
  const recentKey = await plant(ctx, { id: "r1", code: "OFF-20261120-BBBBBB", status: "BUILDING", createdAt: new Date("2026-11-20T18:00:00Z") });
  const k2 = await plant(ctx, { id: "f1", code: "OFF-20261120-CCCCCC", status: "FAILED" });
  ctx.db.entries.push({ packageId: "f1", orderId: "o-1", status: "OFFLOADED" });
  const shared = await plant(ctx, { id: "f2", code: "OFF-20261120-DDDDDD", status: "FAILED" });
  ctx.db.packages.set("v1", { ...ctx.db.packages.get("f2"), id: "v1", status: "EXPORTED" });
  const c = await ctx.engine.cleanupStaleBuilding(CUTOFF);
  assert.equal(c.filesRemoved, 0);
  for (const k of [recentKey, k2, shared]) assert.ok(existsSync(fileOf(ctx.primary, k)), k);
  assert.equal(ctx.db.packages.get("r1").status, "BUILDING");
});

test("cleanup works with only a primary configured and survives a failing store", async () => {
  const ctx = setup(2, {});
  const solo = new OffloadEngine({ store: ctx.store, storage: ctx.primary, now: () => NOW });
  const key = await plant(ctx, { id: "p9", code: "OFF-20261120-EEEEEE", status: "BUILDING", files: ["p"] });
  assert.equal((await solo.cleanupStaleBuilding(CUTOFF)).filesRemoved, 1);
  assert.equal(existsSync(fileOf(ctx.primary, key)), false);
  ctx.store.failStaleBuilding = async () => { throw new Error("db down"); };
  const r = await solo.cleanupStaleBuilding(CUTOFF);
  assert.ok(r.errors >= 1); // reported, not thrown
});

// ---------------------------------------------------------------------------------------------------- restore history
test("full restore after a partial restore: only still-offloaded orders are targets and the run is not PARTIAL", async () => {
  const ctx = setup(3);
  const r = await create(ctx.engine, ids(3));
  const first = await ctx.engine.restorePackage({ packageId: r.packageId, orderIds: ["o-1"], actorId: "a" });
  assert.equal(first.status, "PARTIALLY_RESTORED");
  const second = await ctx.engine.restorePackage({ packageId: r.packageId, actorId: "a" });
  assert.equal(second.counts.requested, 2);
  assert.equal(second.counts.restored, 2);
  assert.equal(second.counts.skipped, 0);
  assert.equal(second.status, "RESTORED");
  const run = ctx.db.runs.at(-1);
  assert.equal(run.kind, "RESTORE");
  assert.equal(run.status, "SUCCESS");
  assert.equal(run.skipped, 0);
});

test("full restore with nothing offloaded is refused (no PARTIAL noise); selective repeat still reports ALREADY_RESTORED", async () => {
  const ctx = setup(2);
  const r = await create(ctx.engine, ids(2));
  await ctx.engine.restorePackage({ packageId: r.packageId, actorId: "a" });
  await assert.rejects(() => ctx.engine.restorePackage({ packageId: r.packageId, actorId: "a" }), /already been restored|nothing to restore/);
  // partially restored + a never-offloaded entry: no order is offloaded
  const ctx2 = setup(2);
  const e = await create(ctx2.engine, ids(2));
  await ctx2.engine.restorePackage({ packageId: e.packageId, orderIds: ["o-1"], actorId: "a" });
  const sel = await ctx2.engine.restorePackage({ packageId: e.packageId, orderIds: ["o-1"], actorId: "a" });
  assert.equal(sel.orders[0].code, "ALREADY_RESTORED");
});

// ---------------------------------------------------------------------------------------------------- free space
test("free space: real probe reports free/total bytes for both locations", async () => {
  const ctx = setup();
  for (const st of [ctx.primary, ctx.secondary]) {
    const p = await st.probe();
    assert.equal(p.writable, true);
    assert.ok(p.freeBytes > 0 && p.totalBytes >= p.freeBytes);
    assert.equal(p.spaceError, undefined);
    assert.ok(!JSON.stringify(p).includes(st.root), "no server path leaks");
  }
  // root that does not exist yet still reports space (nearest existing parent)
  const missing = new LocalOffloadStorage(path.join(tmp(), "a", "b"));
  assert.ok((await missing.freeBytes()) > 0);
});

test("free space: insufficient space in the SECONDARY refuses the package before anything is written anywhere", async () => {
  const ctx = setup();
  ctx.secondary.freeBytes = async () => 1000;
  const before = snap(ctx.db);
  const r = await create(ctx.engine, ids(2));
  assert.equal(r.status, "FAILED");
  assert.match(r.error, /not enough free disk space/);
  assert.equal(snap(ctx.db), before);
  const key = ctx.db.packages.get(r.packageId).storageKey;
  assert.equal(existsSync(fileOf(ctx.primary, key)), false);
  assert.equal(existsSync(fileOf(ctx.secondary, key)), false);
});

test("free space: insufficient space in the PRIMARY refuses the package; existing archives untouched", async () => {
  const ctx = setup(4);
  const good = await create(ctx.engine, ["o-1"]);
  const goodKey = ctx.db.packages.get(good.packageId).storageKey;
  const bytes = readFileSync(fileOf(ctx.primary, goodKey));
  ctx.primary.freeBytes = async () => 10;
  const r = await create(ctx.engine, ["o-2", "o-3"]);
  assert.equal(r.status, "FAILED");
  assert.equal(r.counts.offloaded, 0);
  assert.ok(readFileSync(fileOf(ctx.primary, goodKey)).equals(bytes));
  assert.ok(existsSync(fileOf(ctx.secondary, goodKey)));
});

test("free space: the minimum reserve is honoured (enough for the file but not for file + reserve)", async () => {
  const ctx = setup(2, { minFreeBytes: 10_000_000 });
  ctx.primary.freeBytes = async () => 5_000_000;
  assert.equal((await create(ctx.engine, ids(2))).status, "FAILED");
  ctx.primary.freeBytes = async () => 50_000_000;
  assert.equal((await create(ctx.engine, ids(2))).status, "OFFLOADED");
});

test("probe failure: unreadable free space never blocks or breaks archives (write is still verified); probe reports 'could not be checked'", async () => {
  const ctx = setup();
  ctx.primary.freeBytes = async () => null;
  ctx.secondary.freeBytes = async () => { throw new Error("statfs failed"); };
  const r = await create(ctx.engine, ids(2));
  assert.equal(r.status, "OFFLOADED");
  // a storage whose statfs fails reports unknown space, still writable
  const st = new LocalOffloadStorage(tmp());
  const fsmod = await import("node:fs");
  const real = fsmod.promises.statfs;
  fsmod.promises.statfs = async () => { throw new Error("EPERM"); };
  try {
    const p = await st.probe();
    assert.equal(p.writable, true);
    assert.equal(p.freeBytes, null);
    assert.match(p.spaceError, /could not be checked/);
  } finally { fsmod.promises.statfs = real; }
});

test("probe failure: unwritable location is reported, with no path in the message", async () => {
  const blocker = path.join(tmp(), "afile");
  writeFileSync(blocker, "x"); // a root below a regular file can never be created
  const st = new LocalOffloadStorage(path.join(blocker, "sub"), "secondary storage");
  const p = await st.probe();
  assert.equal(p.writable, false);
  assert.ok(!String(p.error).includes("afile"));
});

// ---------------------------------------------------------------------------------------------------- disabled auto-offload
test("cleanup while auto-offload is DISABLED: runAuto does nothing, cleanup still reclaims the orphans", async () => {
  const ctx = setup();
  const key = await plant(ctx, { id: "d1", code: "OFF-20261120-FFFFFF", status: "BUILDING" });
  const auto = await ctx.engine.runAuto({ enabled: false });
  assert.equal(auto.ran, false);
  assert.equal(existsSync(fileOf(ctx.primary, key)), true, "runAuto must not be what cleans up");
  const c = await ctx.engine.cleanupStaleBuilding(CUTOFF);
  assert.equal(c.filesRemoved, 2);
});

test("wiring: the scheduler runs cleanupStale on every tick BEFORE runAuto, and runAuto no longer hides the cleanup behind the enabled switch", async () => {
  const { readFileSync: rf } = await import("node:fs");
  const sched = rf(new URL("./order-offloading.scheduler.ts", import.meta.url), "utf8");
  assert.ok(sched.indexOf(".cleanupStale()") > 0 && sched.indexOf(".cleanupStale()") < sched.indexOf(".runAuto(null)"));
  const svc = rf(new URL("./order-offloading.service.ts", import.meta.url), "utf8");
  const runAutoBody = svc.slice(svc.indexOf("async runAuto("), svc.indexOf("async autoPreview("));
  assert.ok(!runAutoBody.includes("failStaleBuilding"));
  assert.ok(svc.includes("async cleanupStale()"));
});
