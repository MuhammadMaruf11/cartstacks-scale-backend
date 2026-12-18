// PHASE 07B: dual archive storage. Run: npm run test:offloading-dual
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

register("data:text/javascript," + encodeURIComponent(
  "export async function resolve(s,c,n){try{return await n(s,c)}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e}}",
));
const { OffloadEngine } = await import("./offload.engine.ts");
const { LocalOffloadStorage } = await import("./offload.storage.ts");
const { verifyPackage } = await import("./offload.package.ts");
const { makeBundle, makeFakeStore } = await import("./offload.fake-store.test-helper.mjs");

const NOW = new Date("2026-11-21T00:00:00.000Z");
const tmp = () => mkdtempSync(path.join(tmpdir(), "offload07b-"));
const ids = (n) => Array.from({ length: n }, (_, i) => `o-${i + 1}`);
const fileOf = (st, key) => path.join(st.root, ...key.split("/"));
const corrupt = (st, key) => { const f = fileOf(st, key); const b = readFileSync(f); b[b.length - 40] ^= 0xff; writeFileSync(f, b); };

function setup(n = 2, { withSecondary = true } = {}) {
  const store = makeFakeStore(Array.from({ length: n }, (_, i) => makeBundle(i + 1)));
  const primary = new LocalOffloadStorage(tmp(), "primary storage");
  const secondary = withSecondary ? new LocalOffloadStorage(tmp(), "secondary storage") : null;
  const engine = new OffloadEngine({ store, storage: primary, secondary, now: () => NOW });
  return { store, db: store.db, primary, secondary, engine };
}
const snap = (db) => JSON.stringify([...db.orders]);
const create = (engine, offload = true) => engine.createPackage({ orderIds: ids(2), offload, trigger: "MANUAL", actorId: "a" });

/** Wraps trim so that, at the moment of EVERY trim, both copies must exist on disk and pass full verification. */
function guardTrim(ctx, events) {
  const orig = ctx.store.transaction;
  ctx.store.transaction = (fn) => orig((tx) => fn({
    ...tx,
    trim: async (id, c) => {
      const pkg = ctx.db.packages.get(c.packageId);
      for (const st of [ctx.primary, ctx.secondary]) {
        assert.ok(existsSync(fileOf(st, pkg.storageKey)), "copy must exist before trim");
        const rep = verifyPackage(readFileSync(fileOf(st, pkg.storageKey)), { expectedSha256: pkg.sha256, expectedPackageId: pkg.id, expectedOrderIds: ids(2) });
        assert.equal(rep.ok, true, "copy must verify before trim");
      }
      events.push(`trim:${id}`);
      return tx.trim(id, c);
    },
  }));
}

test("dual-write success: both copies identical + verified, then (and only then) items are trimmed", async () => {
  const ctx = setup();
  const events = [];
  guardTrim(ctx, events);
  const r = await create(ctx.engine);
  assert.equal(r.status, "OFFLOADED");
  assert.equal(r.counts.offloaded, 2);
  assert.deepEqual(events, ["trim:o-1", "trim:o-2"]);
  const pkg = ctx.db.packages.get(r.packageId);
  const a = readFileSync(fileOf(ctx.primary, pkg.storageKey)), b = readFileSync(fileOf(ctx.secondary, pkg.storageKey));
  assert.ok(a.equals(b));
  for (const o of ctx.db.orders.values()) assert.equal(o.items.length, 0);
});

test("no secondary configured: unchanged single-copy behaviour", async () => {
  const ctx = setup(2, { withSecondary: false });
  const r = await create(ctx.engine);
  assert.equal(r.status, "OFFLOADED");
});

test("secondary write failure: nothing trimmed, package FAILED, primary file is NOT deleted", async () => {
  const ctx = setup();
  ctx.secondary.put = async () => { throw new Error("secondary disk gone"); };
  const before = snap(ctx.db);
  const r = await create(ctx.engine);
  assert.equal(r.status, "FAILED");
  assert.equal(r.sourceUntouched, true);
  assert.equal(r.counts.offloaded, 0);
  assert.equal(snap(ctx.db), before);
  assert.match(r.error, /BOTH storage locations/);
  const pkg = ctx.db.packages.get(r.packageId);
  assert.equal(pkg.status, "FAILED");
  assert.ok(existsSync(fileOf(ctx.primary, pkg.storageKey)), "verified primary copy must survive");
});

test("secondary checksum mismatch (corrupt after write): nothing trimmed, primary kept", async () => {
  const ctx = setup();
  const real = ctx.secondary.put.bind(ctx.secondary);
  // the secondary's own read-back is bypassed to prove the engine's independent full verification also catches it
  ctx.secondary.put = async (k, buf) => { const o = await real(k, buf); corrupt(ctx.secondary, k); return o; };
  const before = snap(ctx.db);
  const r = await create(ctx.engine);
  assert.equal(r.status, "FAILED");
  assert.equal(snap(ctx.db), before);
  assert.ok(existsSync(fileOf(ctx.primary, ctx.db.packages.get(r.packageId).storageKey)));
});

test("secondary reports a different checksum than the primary: nothing trimmed", async () => {
  const ctx = setup();
  const real = ctx.secondary.put.bind(ctx.secondary);
  ctx.secondary.put = async (k, buf) => ({ ...(await real(k, buf)), sha256: "0".repeat(64) });
  const before = snap(ctx.db);
  const r = await create(ctx.engine);
  assert.equal(r.status, "FAILED");
  assert.equal(snap(ctx.db), before);
});

test("primary checksum mismatch: nothing trimmed and the secondary is never written", async () => {
  const ctx = setup();
  const real = ctx.primary.put.bind(ctx.primary);
  ctx.primary.put = async (k, buf) => { const o = await real(k, buf); corrupt(ctx.primary, k); return o; };
  const before = snap(ctx.db);
  const r = await create(ctx.engine);
  assert.equal(r.status, "FAILED");
  assert.equal(snap(ctx.db), before);
  assert.equal(existsSync(fileOf(ctx.secondary, ctx.db.packages.get(r.packageId).storageKey)), false);
});

test("never overwrites: an existing secondary file blocks the package (no trim) and is left byte-identical", async () => {
  const ctx = setup();
  const id = "11111111-2222-3333-4444-555555555555";
  ctx.engine = new OffloadEngine({ store: ctx.store, storage: ctx.primary, secondary: ctx.secondary, now: () => NOW, newId: () => id });
  // pre-create the secondary file the engine would want
  const first = await create(ctx.engine, false);
  const key = ctx.db.packages.get(first.packageId).storageKey;
  const sentinel = readFileSync(fileOf(ctx.secondary, key));
  ctx.db.packages.clear(); ctx.db.entries.length = 0;
  await ctx.primary.remove(key); // only primary is free again, secondary still holds the old file
  const before = snap(ctx.db);
  const r = await create(ctx.engine);
  assert.equal(r.status, "FAILED");
  assert.equal(snap(ctx.db), before);
  assert.ok(readFileSync(fileOf(ctx.secondary, key)).equals(sentinel));
});

test("offloadPackage of an older EXPORTED package: missing secondary copy is written from the verified primary, then trimmed", async () => {
  const ctx = setup();
  const legacy = new OffloadEngine({ store: ctx.store, storage: ctx.primary, now: () => NOW });
  const ex = await legacy.createPackage({ orderIds: ids(2), offload: false, trigger: "MANUAL", actorId: "a" });
  const key = ctx.db.packages.get(ex.packageId).storageKey;
  assert.equal(existsSync(fileOf(ctx.secondary, key)), false);
  const events = []; guardTrim(ctx, events);
  const r = await ctx.engine.offloadPackage(ex.packageId, "a");
  assert.equal(r.counts.offloaded, 2);
  assert.ok(readFileSync(fileOf(ctx.primary, key)).equals(readFileSync(fileOf(ctx.secondary, key))));
});

test("offloadPackage: a mismatching existing secondary copy blocks trimming and is not overwritten", async () => {
  const ctx = setup();
  const ex = await create(ctx.engine, false);
  const key = ctx.db.packages.get(ex.packageId).storageKey;
  corrupt(ctx.secondary, key);
  const bad = readFileSync(fileOf(ctx.secondary, key));
  const before = snap(ctx.db);
  const r = await ctx.engine.offloadPackage(ex.packageId, "a");
  assert.equal(r.counts.offloaded, 0);
  assert.equal(r.sourceUntouched, true);
  assert.equal(snap(ctx.db), before);
  assert.ok(readFileSync(fileOf(ctx.secondary, key)).equals(bad));
});

test("restore: corrupt primary falls back ONLY to a fully verified secondary and says so; both bad -> aborted, nothing changed", async () => {
  const ctx = setup();
  const r = await create(ctx.engine);
  const key = ctx.db.packages.get(r.packageId).storageKey;
  corrupt(ctx.primary, key);
  const ok = await ctx.engine.restorePackage({ packageId: r.packageId, actorId: "a" });
  assert.equal(ok.source, "SECONDARY");
  assert.equal(ok.counts.restored, 2);

  const ctx2 = setup();
  const r2 = await create(ctx2.engine);
  const key2 = ctx2.db.packages.get(r2.packageId).storageKey;
  corrupt(ctx2.primary, key2); corrupt(ctx2.secondary, key2);
  const before = snap(ctx2.db);
  const bad = await ctx2.engine.restorePackage({ packageId: r2.packageId, actorId: "a" });
  assert.ok(bad.aborted);
  assert.equal(snap(ctx2.db), before);
});

test("restore with healthy primary reads the primary", async () => {
  const ctx = setup();
  const r = await create(ctx.engine);
  const ok = await ctx.engine.restorePackage({ packageId: r.packageId, actorId: "a" });
  assert.equal(ok.source, "PRIMARY");
});
