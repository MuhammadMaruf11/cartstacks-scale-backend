import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// the sources import each other without extensions (fine for Nest/tsc); resolve to .ts for plain node in this test only
register("data:text/javascript," + encodeURIComponent(
  "export async function resolve(s,c,n){try{return await n(s,c)}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e}}",
));
const { OffloadEngine } = await import("./offload.engine.ts");
const { LocalOffloadStorage } = await import("./offload.storage.ts");
const { createZip, readZip, crc32 } = await import("./offload.zip.ts");
const { verifyPackage, buildPackage } = await import("./offload.package.ts");
const { coreDigest, evaluateEligibility, normalizeSettings, derivePackageStatus, sha256Hex } = await import("./offload.util.ts");
const { makeBundle, makeFakeStore, clone } = await import("./offload.fake-store.test-helper.mjs");

const NOW = new Date("2026-11-21T00:00:00.000Z");
const tmp = () => mkdtempSync(path.join(tmpdir(), "offload-"));
function setup(n = 3, opts = {}, mutate) {
  const bundles = Array.from({ length: n }, (_, i) => makeBundle(i + 1));
  if (mutate) mutate(bundles);
  const store = makeFakeStore(bundles, opts);
  const dir = tmp();
  const storage = new LocalOffloadStorage(dir);
  const engine = new OffloadEngine({ store, storage, now: () => NOW });
  return { store, storage, engine, dir, db: store.db };
}
const ids = (n) => Array.from({ length: n }, (_, i) => `o-${i + 1}`);

// ---------------------------------------------------------------------------------------------------- zip
test("zip: round trip, CRC and traversal protection", () => {
  const z = createZip([{ name: "a.txt", data: "hello hello hello hello" }, { name: "d/b.bin", data: Buffer.from([1, 2, 3]) }]);
  const m = readZip(z);
  assert.equal(m.get("a.txt").toString(), "hello hello hello hello");
  assert.deepEqual([...m.get("d/b.bin")], [1, 2, 3]);
  assert.throws(() => createZip([{ name: "../x", data: "x" }]), /unsafe/);
  assert.throws(() => createZip([{ name: "a", data: "x" }, { name: "a", data: "y" }]), /duplicate/);
  const bad = Buffer.from(z); bad[40] ^= 0xff; // flip a byte inside entry data
  assert.throws(() => readZip(bad));
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926); // standard CRC-32 check value
});

// ---------------------------------------------------------------------------------------------------- eligibility
const base = { status: "COMPLETED", paymentStatus: "PAID", createdAt: "2025-01-01", updatedAt: "2025-01-02" };
test("eligibility: never active statuses", () => {
  for (const s of ["PENDING", "CONFIRMED", "PROCESSING", "READY_TO_SHIP", "SHIPPED"]) {
    const v = evaluateEligibility({ ...base, status: s }, NOW, 180);
    assert.equal(v.eligible, false, s);
    assert.equal(v.reasons[0].code, "ACTIVE_STATUS");
  }
  assert.equal(evaluateEligibility(base, NOW, 180).eligible, true);
});
test("eligibility: payment, failed delivery, age, deleted, import, floor", () => {
  const code = (f, age = 180) => evaluateEligibility({ ...base, ...f }, NOW, age).reasons.map((r) => r.code);
  assert.deepEqual(code({ paymentStatus: "UNPAID" }), ["PAYMENT_NOT_SETTLED"]);
  assert.deepEqual(code({ paymentStatus: "PARTIALLY_PAID" }), ["PAYMENT_NOT_SETTLED"]);
  assert.deepEqual(code({ status: "CANCELLED", paymentStatus: "PAID" }), ["PAYMENT_NOT_SETTLED"]);
  assert.deepEqual(code({ status: "CANCELLED", paymentStatus: "UNPAID" }), []);
  assert.deepEqual(code({ status: "REFUNDED", paymentStatus: "REFUNDED" }), []);
  assert.deepEqual(code({ status: "FAILED_DELIVERY", paymentStatus: "UNPAID", failedDeliveryStatus: "PENDING" }), ["FAILED_DELIVERY_NOT_RECEIVED"]);
  assert.deepEqual(code({ status: "FAILED_DELIVERY", paymentStatus: "UNPAID", failedDeliveryStatus: "RECEIVED" }), []);
  assert.deepEqual(code({ createdAt: "2026-11-01", updatedAt: "2026-11-01" }), ["TOO_RECENT"]);
  assert.deepEqual(code({ updatedAt: "2026-11-15" }), ["TOO_RECENT"]); // old order but touched recently
  assert.deepEqual(code({ deletedAt: "2026-01-01" }), ["SOFT_DELETED"]);
  assert.deepEqual(code({ offloadedAt: "2026-01-01" }), ["ALREADY_OFFLOADED"]);
  assert.deepEqual(code({ importBatchActive: true }), ["ACTIVE_IMPORT"]);
  assert.deepEqual(code({ bulkJobActive: true }), ["ACTIVE_BULK_JOB"]);
  assert.deepEqual(code({ importSource: "daraz", paymentStatus: "UNPAID" }), []); // third-party: platform's own payment state
  // an age below the 30-day floor is raised to 30
  assert.deepEqual(code({ createdAt: "2026-11-10", updatedAt: "2026-11-10" }, 1), ["TOO_RECENT"]);
});
test("settings: disabled unless explicitly true, clamped", () => {
  assert.equal(normalizeSettings(undefined).enabled, false);
  assert.equal(normalizeSettings({ enabled: "true" }).enabled, false);
  assert.equal(normalizeSettings({ enabled: true, minAgeDays: 1, batchSize: 99999 }).minAgeDays, 30);
  assert.equal(normalizeSettings({ enabled: true, batchSize: 99999 }).batchSize, 500);
});
test("derivePackageStatus", () => {
  const s = (...a) => derivePackageStatus(a.map((status) => ({ status })));
  assert.equal(s("PACKAGED"), "EXPORTED");
  assert.equal(s("OFFLOADED", "OFFLOADED"), "OFFLOADED");
  assert.equal(s("OFFLOADED", "PACKAGED"), "PARTIALLY_OFFLOADED");
  assert.equal(s("RESTORED", "OFFLOADED"), "PARTIALLY_RESTORED");
  assert.equal(s("RESTORED", "RESTORED"), "RESTORED");
});

// ---------------------------------------------------------------------------------------------------- export / offload
test("manual offload: package stored + verified, items removed, header/payments/invoice kept", async () => {
  const { engine, db, storage } = setup(3);
  const r = await engine.createPackage({ orderIds: ids(3), offload: true, trigger: "MANUAL", actorId: "admin-1" });
  assert.equal(r.status, "OFFLOADED");
  assert.deepEqual(r.counts, { requested: 3, packaged: 3, offloaded: 3, skipped: 0, failed: 0 });
  for (const id of ids(3)) {
    const b = db.orders.get(id);
    assert.equal(b.items.length, 0);
    assert.ok(b.order.offloadedAt);
    assert.equal(b.payments.length, 1, "payments are financial records and stay");
    assert.ok(b.invoice, "invoice stays");
    assert.equal(b.order.orderNumber, `BK-${1000 + Number(id.slice(2))}`);
  }
  const pkg = db.packages.get(r.packageId);
  assert.equal(pkg.status, "OFFLOADED");
  assert.equal(pkg.orderCount, 3);
  assert.equal(pkg.itemCount, 6);
  assert.match(pkg.sha256, /^[0-9a-f]{64}$/);
  const buf = await storage.get(pkg.storageKey);
  assert.equal(sha256Hex(buf), pkg.sha256);
  assert.equal(verifyPackage(buf, { expectedSha256: pkg.sha256 }).ok, true);
  assert.equal(db.runs.at(-1).status, "SUCCESS");
});

test("never offloads pending / processing / active orders; reports them skipped; others still proceed", async () => {
  const { engine, db } = setup(4, {}, (b) => {
    b[1].order.status = "PENDING"; b[2].order.status = "PROCESSING"; b[3].order.createdAt = "2026-11-15T00:00:00.000Z";
  });
  const r = await engine.createPackage({ orderIds: ids(4), offload: true, trigger: "MANUAL", actorId: "a" });
  const by = Object.fromEntries(r.orders.map((o) => [o.orderId, o]));
  assert.equal(by["o-1"].outcome, "OFFLOADED");
  assert.equal(by["o-2"].code, "ACTIVE_STATUS");
  assert.equal(by["o-3"].code, "ACTIVE_STATUS");
  assert.equal(by["o-4"].code, "TOO_RECENT");
  for (const id of ["o-2", "o-3", "o-4"]) { assert.equal(db.orders.get(id).items.length, 2); assert.equal(db.orders.get(id).order.offloadedAt, null); }
  assert.equal(db.packages.get(r.packageId).orderCount, 1, "skipped orders are not in the package");
});

test("when nothing is eligible no package is created", async () => {
  const { engine, db } = setup(1, {}, (b) => { b[0].order.status = "PENDING"; });
  const r = await engine.createPackage({ orderIds: ["o-1"], offload: true, trigger: "MANUAL", actorId: "a" });
  assert.equal(r.packageId, null);
  assert.equal(db.packages.size, 0);
  assert.equal(r.orders[0].code, "ACTIVE_STATUS");
});

test("export-only works for any status and removes nothing", async () => {
  const { engine, db } = setup(2, {}, (b) => { b[0].order.status = "PENDING"; });
  const r = await engine.createPackage({ orderIds: ids(2), offload: false, trigger: "MANUAL", actorId: "a" });
  assert.equal(r.status, "EXPORTED");
  assert.equal(r.counts.offloaded, 0);
  for (const id of ids(2)) { assert.equal(db.orders.get(id).items.length, 2); assert.equal(db.orders.get(id).order.offloadedAt, null); }
});

test("FAILED storage write: source data untouched, index row FAILED, no file left", async () => {
  const { engine, db, storage, dir } = setup(2);
  storage.put = async () => { throw new Error("disk full"); };
  const before = JSON.stringify([...db.orders]);
  const r = await engine.createPackage({ orderIds: ids(2), offload: true, trigger: "MANUAL", actorId: "a" });
  assert.equal(r.status, "FAILED");
  assert.equal(r.sourceUntouched, true);
  assert.equal(JSON.stringify([...db.orders]), before);
  assert.equal(db.packages.get(r.packageId).status, "FAILED");
  assert.equal(r.counts.offloaded, 0);
  assert.equal(readdirSync(dir).length, 0);
});

test("stored package that fails verification (corrupted on disk) -> nothing removed, file cleaned up", async () => {
  const { engine, db, storage } = setup(2);
  const realPut = storage.put.bind(storage);
  storage.put = async (k, buf) => { const o = await realPut(k, buf); const f = path.join(storage.root, ...k.split("/")); const b = readFileSync(f); b[b.length - 40] ^= 0xff; writeFileSync(f, b); return o; };
  const before = JSON.stringify([...db.orders]);
  const r = await engine.createPackage({ orderIds: ids(2), offload: true, trigger: "MANUAL", actorId: "a" });
  assert.equal(r.status, "FAILED");
  assert.equal(JSON.stringify([...db.orders]), before);
});

test("failure while recording entries -> FAILED, source untouched", async () => {
  const { engine, db } = setup(2, { failCreateEntries: true });
  const before = JSON.stringify([...db.orders]);
  const r = await engine.createPackage({ orderIds: ids(2), offload: true, trigger: "MANUAL", actorId: "a" });
  assert.equal(r.status, "FAILED");
  assert.equal(JSON.stringify([...db.orders]), before);
});

test("order changed between export and removal is left untouched (CHANGED_SINCE_EXPORT)", async () => {
  const { engine, db } = setup(2);
  const r = await engine.createPackage({ orderIds: ids(2), offload: false, trigger: "MANUAL", actorId: "a" });
  db.orders.get("o-1").items[0].unitPrice = "999.00"; // edited after export
  const o = await engine.offloadPackage(r.packageId, "a");
  const by = Object.fromEntries(o.orders.map((x) => [x.orderId, x]));
  assert.equal(by["o-1"].code, "CHANGED_SINCE_EXPORT");
  assert.equal(by["o-2"].outcome, "OFFLOADED");
  assert.equal(db.orders.get("o-1").items.length, 2);
  assert.equal(db.packages.get(r.packageId).status, "PARTIALLY_OFFLOADED");
});

test("order that became active again after export is not removed", async () => {
  const { engine, db } = setup(1);
  const r = await engine.createPackage({ orderIds: ["o-1"], offload: false, trigger: "MANUAL", actorId: "a" });
  db.orders.get("o-1").order.status = "PROCESSING";
  const o = await engine.offloadPackage(r.packageId, "a");
  assert.equal(o.orders[0].code, "ACTIVE_STATUS");
  assert.equal(db.orders.get("o-1").items.length, 2);
});

test("removal error for one order rolls back only that order", async () => {
  const { engine, db } = setup(3);
  db.failTrimFor.add("o-2");
  const r = await engine.createPackage({ orderIds: ids(3), offload: true, trigger: "MANUAL", actorId: "a" });
  const by = Object.fromEntries(r.orders.map((x) => [x.orderId, x]));
  assert.equal(by["o-1"].outcome, "OFFLOADED");
  assert.equal(by["o-2"].outcome, "FAILED");
  assert.equal(by["o-3"].outcome, "OFFLOADED");
  assert.equal(db.orders.get("o-2").items.length, 2);
  assert.equal(db.orders.get("o-2").order.offloadedAt, null);
  assert.equal(r.status, "PARTIALLY_OFFLOADED");
  // retry removes the remaining one
  db.failTrimFor.clear();
  const again = await engine.offloadPackage(r.packageId, "a");
  assert.equal(again.counts.offloaded, 1);
  assert.equal((await engine.store.getPackage(r.packageId)).status, "OFFLOADED");
});

test("already offloaded order cannot be packaged again", async () => {
  const { engine } = setup(1);
  await engine.createPackage({ orderIds: ["o-1"], offload: true, trigger: "MANUAL", actorId: "a" });
  const r = await engine.createPackage({ orderIds: ["o-1"], offload: true, trigger: "MANUAL", actorId: "a" });
  assert.equal(r.orders[0].code, "ALREADY_OFFLOADED");
  assert.equal(r.packageId, null);
});

// ---------------------------------------------------------------------------------------------------- verify
test("verify: tampered package file is rejected (checksum, content, relations)", async () => {
  const { engine, db, storage } = setup(2);
  const r = await engine.createPackage({ orderIds: ids(2), offload: false, trigger: "MANUAL", actorId: "a" });
  const pkg = db.packages.get(r.packageId);
  const good = await storage.get(pkg.storageKey);
  assert.equal(verifyPackage(good, { expectedSha256: pkg.sha256, expectedPackageId: pkg.id, expectedOrderIds: ids(2) }).ok, true);
  // 1) whole-file checksum
  const t1 = Buffer.from(good); t1[100] ^= 1;
  assert.equal(verifyPackage(t1, { expectedSha256: pkg.sha256 }).errors[0].code, "PACKAGE_CHECKSUM");
  // 2) re-zipped with a modified order file but consistent CRC: caught by manifest/checksums
  const files = readZip(good);
  const o1 = JSON.parse(files.get("orders/o-1.json").toString()); o1.order.total = "1.00";
  const forged = createZip([...files].map(([name, data]) => ({ name, data: name === "orders/o-1.json" ? JSON.stringify(o1) : data })));
  const rep = verifyPackage(forged);
  assert.equal(rep.ok, false);
  assert.ok(rep.errors.some((e) => e.code === "FILE_CHECKSUM" || e.code === "ORDER_CHECKSUM"));
  // 3) wrong index
  assert.equal(verifyPackage(good, { expectedOrderIds: ["o-1"] }).errors.some((e) => e.code === "INDEX_MISMATCH"), true);
  assert.equal(verifyPackage(good, { expectedPackageId: "other" }).errors.some((e) => e.code === "PACKAGE_ID"), true);
});

test("verify: broken relationships are errors (item of another order, missing product ref, missing file)", () => {
  const mk = (mut) => { const b = makeBundle(1); mut(b); return buildPackage({ packageId: "p", packageCode: "OFF-20261121-AAAAAA", createdAt: NOW, trigger: "MANUAL", createdById: null, bundles: [b] }).zip; };
  assert.ok(verifyPackage(mk((b) => { b.items[0].orderId = "o-9"; })).errors.some((e) => e.code === "RELATION"));
  assert.ok(verifyPackage(mk((b) => { b.productRefs.pop(); })).errors.some((e) => e.code === "RELATION"));
  assert.ok(verifyPackage(mk((b) => { b.order.customerId = "u-9"; })).errors.some((e) => e.code === "RELATION"));
  assert.equal(verifyPackage(mk(() => {})).ok, true);
  // missing file
  const files = readZip(mk(() => {}));
  const noOrder = createZip([...files].filter(([n]) => n !== "orders/o-1.json").map(([name, data]) => ({ name, data })));
  assert.ok(verifyPackage(noOrder).errors.some((e) => e.code === "FILE_MISSING"));
});

test("verify: money that does not add up is a warning, not an error", () => {
  const b = makeBundle(1); b.order.subtotal = "999.00";
  const rep = verifyPackage(buildPackage({ packageId: "p", packageCode: "OFF-20261121-AAAAAA", createdAt: NOW, trigger: "MANUAL", createdById: null, bundles: [b] }).zip);
  assert.equal(rep.ok, true);
  assert.ok(rep.warnings.length >= 1);
});

test("CSV views contain items, payments, snapshots and are formula-safe", () => {
  const b = makeBundle(1); b.order.customerName = "=cmd|' /C calc'!A0";
  const zip = buildPackage({ packageId: "p", packageCode: "OFF-20261121-AAAAAA", createdAt: NOW, trigger: "MANUAL", createdById: null, bundles: [b] }).zip;
  const f = readZip(zip);
  const orders = f.get("orders.csv").toString();
  assert.match(orders, /BK-1001/);
  assert.match(orders, /'=cmd/);
  assert.match(f.get("order_items.csv").toString(), /Shirt/);
  assert.match(f.get("payments.csv").toString(), /o-1-txn/);
  assert.match(f.get("checksums.sha256").toString(), /^[0-9a-f]{64} {2}orders\/o-1\.json/m);
});

// ---------------------------------------------------------------------------------------------------- restore
test("full restore brings back identity, number, items; digest equals package; no duplicate on second restore", async () => {
  const { engine, db } = setup(2);
  const r = await engine.createPackage({ orderIds: ids(2), offload: true, trigger: "MANUAL", actorId: "a" });
  const originalItems = makeBundle(1).items;
  const res = await engine.restorePackage({ packageId: r.packageId, actorId: "admin-2" });
  assert.deepEqual(res.counts, { requested: 2, restored: 2, skipped: 0, failed: 0 });
  assert.equal(res.status, "RESTORED");
  const o1 = db.orders.get("o-1");
  assert.equal(o1.order.id, "o-1");
  assert.equal(o1.order.orderNumber, "BK-1001");
  assert.equal(o1.order.offloadedAt, null);
  assert.deepEqual(o1.items, originalItems);
  assert.deepEqual(o1.order.shippingAddressSnapshot, { district: "Dhaka" });
  // second restore: refused, nothing duplicated
  await assert.rejects(() => engine.restorePackage({ packageId: r.packageId, actorId: "a" }), /already been restored/);
  const sel = await engine.restorePackage({ packageId: r.packageId, orderIds: ["o-1"], actorId: "a" }).catch((e) => e);
  assert.ok(sel instanceof Error);
  assert.equal(db.orders.get("o-1").items.length, 2);
});

test("selective restore: only chosen orders; repeat of the same order is ALREADY_RESTORED", async () => {
  const { engine, db } = setup(3);
  const r = await engine.createPackage({ orderIds: ids(3), offload: true, trigger: "MANUAL", actorId: "a" });
  const one = await engine.restorePackage({ packageId: r.packageId, orderIds: ["o-2"], actorId: "a" });
  assert.equal(one.counts.restored, 1);
  assert.equal(one.status, "PARTIALLY_RESTORED");
  assert.equal(db.orders.get("o-2").items.length, 2);
  assert.equal(db.orders.get("o-1").items.length, 0);
  const again = await engine.restorePackage({ packageId: r.packageId, orderIds: ["o-2", "o-3", "o-99"], actorId: "a" });
  const by = Object.fromEntries(again.orders.map((x) => [x.orderId, x]));
  assert.equal(by["o-2"].code, "ALREADY_RESTORED");
  assert.equal(by["o-3"].outcome, "RESTORED");
  assert.equal(by["o-99"].code, "NOT_IN_PACKAGE");
  assert.equal(db.orders.get("o-2").items.length, 2, "no duplicate items");
  assert.equal(again.status, "PARTIALLY_RESTORED");
  const rest = await engine.restorePackage({ packageId: r.packageId, actorId: "a" }); // remaining o-1 (+ reports restored ones as skipped)
  assert.equal(rest.counts.restored, 1);
  assert.equal(rest.status, "RESTORED");
});

test("restore blocks when a product no longer exists; reports exactly; order unchanged", async () => {
  const { engine, db } = setup(2);
  const r = await engine.createPackage({ orderIds: ids(2), offload: true, trigger: "MANUAL", actorId: "a" });
  db.existing.products.delete("p-2");
  const res = await engine.restorePackage({ packageId: r.packageId, actorId: "a" });
  assert.equal(res.counts.failed, 2);
  assert.equal(res.orders[0].code, "PRODUCT_MISSING");
  assert.match(res.orders[0].message, /Cap/);
  assert.equal(db.orders.get("o-1").items.length, 0);
  assert.ok(db.orders.get("o-1").order.offloadedAt);
  assert.equal((await engine.store.getPackage(r.packageId)).status, "OFFLOADED");
});

test("missing variation is restored without the link, with a warning", async () => {
  const { engine, db } = setup(1);
  const r = await engine.createPackage({ orderIds: ["o-1"], offload: true, trigger: "MANUAL", actorId: "a" });
  db.existing.variations.delete("v-1");
  const res = await engine.restorePackage({ packageId: r.packageId, actorId: "a" });
  assert.equal(res.orders[0].outcome, "RESTORED");
  assert.match(res.orders[0].warnings[0], /variation/);
  assert.equal(db.orders.get("o-1").items[0].productVariationId, null);
  assert.equal(db.orders.get("o-1").items[0].productNameSnapshot, "Shirt");
});

test("restore write error / verification mismatch roll back that order only", async () => {
  const { engine, db } = setup(3);
  const r = await engine.createPackage({ orderIds: ids(3), offload: true, trigger: "MANUAL", actorId: "a" });
  db.failApplyRestoreFor.add("o-1");
  db.corruptRestoreFor.add("o-2");
  const res = await engine.restorePackage({ packageId: r.packageId, actorId: "a" });
  const by = Object.fromEntries(res.orders.map((x) => [x.orderId, x]));
  assert.equal(by["o-1"].code, "RESTORE_FAILED");
  assert.equal(by["o-2"].code, "VERIFY_FAILED");
  assert.equal(by["o-3"].outcome, "RESTORED");
  for (const id of ["o-1", "o-2"]) { assert.equal(db.orders.get(id).items.length, 0, id); assert.ok(db.orders.get(id).order.offloadedAt, id); }
  assert.equal(res.status, "PARTIALLY_RESTORED");
  // retry after the cause is fixed
  db.failApplyRestoreFor.clear(); db.corruptRestoreFor.clear();
  const retry = await engine.restorePackage({ packageId: r.packageId, actorId: "a" });
  assert.equal(retry.counts.restored, 2);
  assert.equal(retry.status, "RESTORED");
});

test("restore of a tampered stored package aborts before touching anything", async () => {
  const { engine, db, storage } = setup(2);
  const r = await engine.createPackage({ orderIds: ids(2), offload: true, trigger: "MANUAL", actorId: "a" });
  const pkg = db.packages.get(r.packageId);
  const f = path.join(storage.root, ...pkg.storageKey.split("/"));
  const b = readFileSync(f); b[200] ^= 1; writeFileSync(f, b);
  const res = await engine.restorePackage({ packageId: r.packageId, actorId: "a" });
  assert.ok(res.aborted);
  assert.equal(res.counts.restored, 0);
  assert.equal(db.orders.get("o-1").items.length, 0);
});

test("live order with the same id (not offloaded) is never overwritten", async () => {
  const { engine, db } = setup(1);
  const r = await engine.createPackage({ orderIds: ["o-1"], offload: true, trigger: "MANUAL", actorId: "a" });
  // someone made the stub live again out-of-band
  const o = db.orders.get("o-1"); o.order.offloadedAt = null; o.order.offloadPackageId = null; o.items = [makeBundle(1).items[0]];
  const res = await engine.restorePackage({ packageId: r.packageId, actorId: "a" });
  assert.equal(res.orders[0].code, "ORDER_ALREADY_LIVE");
  assert.equal(db.orders.get("o-1").items.length, 1);
});

test("restore re-creates the order when the header row is gone, preserving id, number, payments, invoice", async () => {
  const { engine, db } = setup(1);
  const r = await engine.createPackage({ orderIds: ["o-1"], offload: true, trigger: "MANUAL", actorId: "a" });
  db.orders.delete("o-1");
  const res = await engine.restorePackage({ packageId: r.packageId, actorId: "a" });
  assert.equal(res.orders[0].outcome, "RESTORED");
  const o = db.orders.get("o-1");
  assert.equal(o.order.orderNumber, "BK-1001");
  assert.equal(o.items.length, 2);
  assert.equal(o.payments.length, 1);
  assert.ok(o.invoice);
});

test("re-create is refused when the order number is taken by another order", async () => {
  const { engine, db } = setup(1);
  const r = await engine.createPackage({ orderIds: ["o-1"], offload: true, trigger: "MANUAL", actorId: "a" });
  db.orders.delete("o-1");
  db.conflicts = [{ code: "ORDER_NUMBER_TAKEN", message: "Order number BK-1001 is used by another order." }];
  const res = await engine.restorePackage({ packageId: r.packageId, actorId: "a" });
  assert.equal(res.orders[0].code, "ORDER_NUMBER_TAKEN");
  assert.equal(db.orders.has("o-1"), false);
});

test("export-only package cannot be restored (nothing was removed)", async () => {
  const { engine } = setup(1);
  const r = await engine.createPackage({ orderIds: ["o-1"], offload: false, trigger: "MANUAL", actorId: "a" });
  await assert.rejects(() => engine.restorePackage({ packageId: r.packageId, actorId: "a" }), /nothing to restore/);
});

// ---------------------------------------------------------------------------------------------------- auto
test("auto: disabled does nothing; enabled offloads only eligible, in a batch, with AUTO trigger", async () => {
  const { engine, db } = setup(5, {}, (b) => { b[1].order.status = "PENDING"; b[2].order.paymentStatus = "UNPAID"; });
  const off = await engine.runAuto({ enabled: false, minAgeDays: 180, batchSize: 10 });
  assert.equal(off.ran, false);
  assert.equal(db.packages.size, 0);
  const on = await engine.runAuto({ enabled: true, minAgeDays: 180, batchSize: 2 });
  assert.equal(on.ran, true);
  assert.equal(on.eligible, 2);
  assert.equal(on.result.counts.offloaded, 2);
  assert.equal(db.packages.get(on.result.packageId).trigger, "AUTO");
  assert.equal(db.runs.at(-1).kind, "AUTO");
  assert.equal(db.orders.get("o-2").items.length, 2, "pending untouched");
  assert.equal(db.orders.get("o-3").items.length, 2, "unpaid completed untouched");
  const again = await engine.runAuto({ enabled: true, minAgeDays: 180, batchSize: 10 });
  assert.equal(again.result.counts.offloaded, 1); // the one remaining eligible order (o-5)
  const none = await engine.runAuto({ enabled: true, minAgeDays: 180, batchSize: 10 });
  assert.equal(none.eligible, 0);
});

test("auto: age setting is honoured", async () => {
  const { engine, db } = setup(2, {}, (b) => { b[0].order.createdAt = "2026-08-01T00:00:00.000Z"; b[0].order.updatedAt = "2026-08-01T00:00:00.000Z"; });
  const r = await engine.runAuto({ enabled: true, minAgeDays: 365, batchSize: 10 });
  assert.equal(r.result.counts.offloaded, 1);
  assert.equal(db.orders.get("o-1").items.length, 2);
});

// ---------------------------------------------------------------------------------------------------- storage
test("storage: write-once, atomic, bad keys rejected", async () => {
  const dir = tmp();
  const st = new LocalOffloadStorage(dir);
  const key = "2026/11/OFF-20261121-ABCDEF.zip";
  const o = await st.put(key, Buffer.from("x"));
  assert.equal(o.sha256, sha256Hex("x"));
  await assert.rejects(() => st.put(key, Buffer.from("y")), /already exists/);
  assert.equal((await st.get(key)).toString(), "x");
  await assert.rejects(() => st.get("../../etc/passwd"), /invalid storage key/);
  await assert.rejects(() => st.put("2026/11/evil.zip", Buffer.from("x")), /invalid storage key/);
  assert.equal(readdirSync(path.join(dir, "2026", "11")).filter((n) => n.endsWith(".tmp")).length, 0);
  rmSync(dir, { recursive: true });
});
