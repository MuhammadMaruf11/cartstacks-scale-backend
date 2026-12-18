// PHASE 11EI — order audit trail, RBAC and regression tests (plain node:test; no Nest / Prisma / database).
//   node --test src/modules/orders/order-audit.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

// extensionless relative imports -> .ts ; '@prisma/client' (types/enums only here) -> empty enum stubs
register("data:text/javascript," + encodeURIComponent(
  "export async function resolve(s,c,n){if(s==='@prisma/client')return{url:'data:text/javascript,export const OrderCreationChannel={},OrderStatus={},PaymentStatus={}',shortCircuit:true};" +
  "try{return await n(s,c)}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e}}",
));
const A = await import("./order-audit.util.ts");
const F = await import("./order-foundation.util.ts");
const C = await import("../rbac/permission-catalog.ts");
const root = process.cwd();
const read = (p) => readFileSync(path.join(root, p), "utf8");

// in-memory OrderEvent table with the real unique(dedupeKey) behaviour (P2002) and an async gap to force interleaving
function fakeDb() {
  const rows = [];
  return {
    rows,
    orderEvent: {
      async create({ data }) {
        await new Promise((r) => setImmediate(r));
        if (data.dedupeKey && rows.some((r) => r.dedupeKey === data.dedupeKey)) {
          const e = new Error("unique"); e.code = "P2002"; e.meta = { target: ["dedupeKey"] }; throw e;
        }
        const row = { id: `e${rows.length + 1}`, ...data };
        rows.push(row);
        return { id: row.id };
      },
    },
  };
}
const base = (o = {}) => ({ orderId: "o1", orderNumber: "ORD-1", type: "DETAILS_EDITED", actorType: "ADMIN", actorId: "u1", ...o });

// ------------------------------------------------------------------------------------------- field diffs
test("detail diff keeps old/new, masks PII, skips unchanged and not-edited fields", () => {
  const cur = { customerName: "Rahim Uddin", customerPhone: "01711112222", customerEmail: "r@x.com", shippingAddress: "House 1, Road 2, Dhaka" };
  const ch = A.diffFields(cur, { customerName: "Rahim Uddin", customerPhone: "01899990000", shippingAddress: "House 9, Road 2, Dhaka", customerEmail: undefined }, A.DETAIL_FIELDS);
  assert.deepEqual(ch.map((c) => c.field), ["customerPhone", "shippingAddress"]);
  const phone = ch[0];
  assert.equal(phone.category, "customer");
  assert.equal(phone.from, "***222"); assert.equal(phone.to, "***000");
  assert.notEqual(phone.fromDigest, phone.toDigest);
  const blob = JSON.stringify(ch);
  assert.ok(!blob.includes("01711112222") && !blob.includes("House 9") && !blob.includes("House 1"), "no raw PII stored");
  assert.equal(ch[1].category, "address");
});

test("pricing diff compares numerically (Decimal strings, 100 vs '100.00' is no change)", () => {
  const cur = { subtotal: "100.00", discountAmount: 0, deliveryCharge: "60.00", platformFee: 0, total: "160.00" };
  assert.deepEqual(A.diffFields(cur, { subtotal: 100, total: 160 }, A.PRICING_FIELDS), []);
  const ch = A.diffFields(cur, { discountAmount: 10, total: 150 }, A.PRICING_FIELDS);
  assert.deepEqual(ch.map((c) => [c.field, c.from, c.to]), [["discountAmount", 0, 10], ["total", 160, 150]]);
});

test("third-party detail fields (platform, external status/payment, payment method) are recorded with values", () => {
  const ch = A.diffFields({ externalStatus: "pending", sourcePlatform: "daraz" }, { externalStatus: "shipped", sourcePlatform: "daraz", paymentMethodSnapshot: "bKash" }, A.DETAIL_FIELDS);
  assert.deepEqual(ch.map((c) => [c.field, c.from, c.to]), [["externalStatus", "pending", "shipped"], ["paymentMethodSnapshot", null, "bKash"]]);
});

// ------------------------------------------------------------------------------------------- context / source
test("no ambient context: metadata is untouched (existing events stay byte-identical)", () => {
  const d = F.buildOrderEventData(base({ metadata: { fields: ["customerName"] } }));
  assert.deepEqual(d.metadata, { fields: ["customerName"] });
  assert.equal(F.buildOrderEventData(base()).metadata, undefined);
});

test("bulk / csv / offload context tags source.via and runId; explicit caller keys win", async () => {
  await A.runWithOrderAudit({ via: "BULK_ACTION", runId: "r1" }, async () => {
    await Promise.resolve();
    const d = F.buildOrderEventData(base({ type: "DELETED" }));
    assert.deepEqual(d.metadata, { source: { via: "BULK_ACTION", runId: "r1" } });
    const d2 = F.buildOrderEventData(base({ metadata: { source: { via: "OFFLOAD" }, x: 1 } }));
    assert.equal(d2.metadata.source.via, "OFFLOAD"); assert.equal(d2.metadata.x, 1);
  });
  assert.equal(A.currentOrderAudit(), undefined, "context does not leak after the run");
});

test("concurrent runs never see each other's source", async () => {
  const seen = await Promise.all(["BULK_ACTION", "BULK_CSV", "IMPORT", "OFFLOAD"].map((via, i) =>
    A.runWithOrderAudit({ via, runId: `r${i}` }, async () => {
      await new Promise((r) => setTimeout(r, 5 - i));
      return F.buildOrderEventData(base()).metadata.source;
    })));
  assert.deepEqual(seen.map((s) => s.via), ["BULK_ACTION", "BULK_CSV", "IMPORT", "OFFLOAD"]);
});

test("oversize detail is dropped but the event and its source are kept", async () => {
  await A.runWithOrderAudit({ via: "BULK_CSV", runId: "b" }, () => {
    const d = F.buildOrderEventData(base({ metadata: { changes: "x".repeat(9000) } }));
    assert.deepEqual(d.metadata, { truncated: true, source: { via: "BULK_CSV", runId: "b" } });
  });
});

// ------------------------------------------------------------------------------------------- duplicates / concurrency
test("duplicate operation: same dedupeKey stored once even under 25 concurrent writers", async () => {
  const db = fakeDb();
  const res = await Promise.all(Array.from({ length: 25 }, () => F.recordOrderEvent(db, base({ type: "ITEMS_EDITED", dedupeKey: "items:o1:k1" }))));
  assert.equal(res.filter((r) => r.created).length, 1);
  assert.equal(db.rows.length, 1);
});

test("different operations on one order are all kept; events are append-only inserts", async () => {
  const db = fakeDb();
  await Promise.all([
    F.recordOrderEvent(db, base({ type: "STATUS_CHANGED", fromStatus: "PENDING", toStatus: "CONFIRMED" })),
    F.recordOrderEvent(db, base({ type: "PAYMENT_STATUS_CHANGED", fromPaymentStatus: "UNPAID", toPaymentStatus: "PAID" })),
    F.recordOrderEvent(db, base({ type: "DELETED" })),
  ]);
  assert.equal(db.rows.length, 3);
  assert.equal(typeof db.orderEvent.update, "undefined"); assert.equal(typeof db.orderEvent.delete, "undefined");
});

test("a non-duplicate failure is not swallowed; unknown type / actor are rejected", async () => {
  const db = { orderEvent: { create: async () => { const e = new Error("db down"); e.code = "P1001"; throw e; } } };
  await assert.rejects(() => F.recordOrderEvent(db, base({ dedupeKey: "k" })), /db down/);
  assert.throws(() => F.buildOrderEventData(base({ type: "NOPE" })), /unknown order event type/);
  assert.throws(() => F.buildOrderEventData(base({ actorType: "ROOT" })), /unknown order event actor/);
});

// ------------------------------------------------------------------------------------------- Website & Third-party
test("Website and Third-party lifecycle: every event type records actor, channel and platform-neutral shape", () => {
  const web = [
    base({ type: "CREATED", channel: "WEBSITE", actorType: "CUSTOMER", toStatus: "PENDING", toPaymentStatus: "UNPAID" }),
    base({ type: "DETAILS_EDITED", channel: "WEBSITE", metadata: { fieldChanges: A.diffFields({ customerName: "A" }, { customerName: "B" }, A.DETAIL_FIELDS) } }),
    base({ type: "STATUS_CHANGED", fromStatus: "PENDING", toStatus: "CONFIRMED" }),
    base({ type: "DELETED", note: "dup" }), base({ type: "RESTORED" }),
    base({ type: "OFFLOADED", channel: "WEBSITE" }), base({ type: "OFFLOAD_RESTORED", channel: "WEBSITE" }),
  ];
  const tp = [
    base({ orderId: "o2", type: "IMPORTED", channel: "THIRD_PARTY", toStatus: "PENDING", metadata: { source: "daraz" } }),
    base({ orderId: "o2", type: "IMPORTED", channel: "CSV_IMPORT", actorType: "IMPORT", dedupeKey: "import:r1:created" }),
    base({ orderId: "o2", type: "ITEMS_EDITED", channel: "THIRD_PARTY", metadata: { totals: { before: { total: 100 }, after: { total: 90 } } } }),
    base({ orderId: "o2", type: "OFFLOADED", channel: "THIRD_PARTY" }),
  ];
  for (const e of [...web, ...tp]) {
    const d = F.buildOrderEventData(e);
    assert.ok(d.actorType && d.type && d.orderId);
  }
  assert.equal(F.buildOrderEventData(web[0]).channel, "WEBSITE");
  assert.equal(F.buildOrderEventData(tp[0]).channel, "THIRD_PARTY");
  for (const t of ["CREATED", "IMPORTED", "DETAILS_EDITED", "ITEMS_EDITED", "STATUS_CHANGED", "PAYMENT_STATUS_CHANGED", "DELETED", "RESTORED", "OFFLOADED", "OFFLOAD_RESTORED"]) {
    assert.ok(F.ORDER_EVENT_TYPES.includes(t), t);
  }
});

test("source wiring: bulk, CSV, import and offloading paths tag their events (static check)", () => {
  assert.match(read("src/modules/orders/bulk-actions/order-bulk-actions.service.ts"), /runWithOrderAudit\(\{ via: 'BULK_ACTION' \}, \(\) => this\.orders\.remove/);
  assert.match(read("src/modules/orders/bulk-actions/order-bulk-actions.service.ts"), /runWithOrderAudit\(\{ via: 'BULK_ACTION' \}, \(\) => this\.orders\.restore/);
  assert.match(read("src/modules/orders/bulk-actions/order-bulk-actions.service.ts"), /runWithOrderAudit\(\{ via: 'BULK_ACTION' \}, \(\) => this\.applyEditInner/);
  assert.match(read("src/modules/orders/orders-bulk.service.ts"), /via: 'BULK_ACTION'/);
  assert.match(read("src/modules/orders/bulk-csv/order-bulk-csv.service.ts"), /via: 'BULK_CSV'/);
  assert.match(read("src/modules/orders/import/order-import.service.ts"), /via: 'IMPORT'/);
  const store = read("src/modules/order-offloading/offload.prisma-store.ts");
  assert.equal((store.match(/via: 'OFFLOAD'/g) ?? []).length, 2);
});

// ------------------------------------------------------------------------------------------- redaction / retention
test("orders.view callers get events without old/new detail; orders.audit callers get everything", () => {
  const ev = { id: "e", type: "ITEMS_EDITED", metadata: { requestSignature: "s", changes: [1], totals: { a: 1 }, priceChanges: [2], source: { via: "BULK_ACTION" }, stock: "DEDUCTED" } };
  const red = A.redactAuditEvent(ev);
  assert.deepEqual(red.metadata, { requestSignature: "s", source: { via: "BULK_ACTION" }, stock: "DEDUCTED", detailRedacted: true });
  assert.ok(ev.metadata.changes, "input not mutated");
  const plain = { id: "e2", metadata: { stock: "NEUTRAL" } };
  assert.equal(A.redactAuditEvent(plain), plain);
  assert.equal(A.redactAuditEvent({ id: "e3" }).id, "e3");
  const svc = read("src/modules/orders/orders.service.ts");
  assert.match(svc, /opts\.detail \? rows : rows\.map\(\(r\) => redactAuditEvent\(r\)\)/);
});

test("deleted / offloaded orders keep traceable history: events have no FK and are read by orderId only", () => {
  const schema = read("prisma/schema.prisma");
  const m = schema.slice(schema.indexOf("model OrderEvent {"));
  const body = m.slice(0, m.indexOf("\n}"));
  assert.ok(!/order\s+Order\b/.test(body), "OrderEvent must not FK to Order (no cascade delete)");
  const svc = read("src/modules/orders/orders.service.ts");
  assert.match(svc, /async getAuditTrail\(orderId: string, limit = 200\) \{\s*return this\.queryEvents\(\{ orderId \}, limit\);/);
  assert.match(svc, /findOne\(id, \{ includeDeleted: true \}\);\s*const rows = await this\.queryEvents/);
  const off = read("src/modules/order-offloading/offload.prisma-store.ts");
  assert.ok(!/orderEvent\.(delete|deleteMany|update)\b/.test(off), "offloading never removes or rewrites events");
});

// ------------------------------------------------------------------------------------------- RBAC
const keys = C.PERMISSION_CATALOG.map((p) => p.key);
test("orders.audit exists once, is excluded from default Admin and Staff, and Super Admin keeps the wildcard", () => {
  assert.equal(keys.filter((k) => k === "orders.audit").length, 1);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(!C.DEFAULT_ROLE_PERMISSIONS["admin"].includes("orders.audit"));
  assert.ok(!C.DEFAULT_ROLE_PERMISSIONS["staff"].includes("orders.audit"));
  assert.equal(C.DEFAULT_ROLE_PERMISSIONS["super-admin"], "*");
});

test("role defaults are not widened: Admin default = everything it had before, minus the sensitive keys; Staff is unchanged", () => {
  const admin = C.DEFAULT_ROLE_PERMISSIONS["admin"];
  const excluded = keys.filter((k) => !admin.includes(k)).sort();
  assert.deepEqual(excluded, ["media.force_delete", "orders.audit", "orders.csv_archive", "orders.export_internal", "orders.force_process", "orders.offload", "orders.offload_restore", "roles.manage", "system.db_backup", "system.db_restore_rehearsal"]);
  const staff = C.DEFAULT_ROLE_PERMISSIONS["staff"];
  for (const k of ["orders.delete", "orders.restore", "orders.bulk_update", "orders.edit_pricing", "orders.offload", "orders.offload_restore", "orders.csv_archive", "system.db_backup", "orders.audit", "orders.create", "orders.update", "orders.cancel", "orders.refund"]) {
    assert.ok(!staff.includes(k), `staff must not default-have ${k}`);
  }
  assert.ok(staff.includes("orders.view"), "staff still reads orders / basic history");
});

test("the migration only inserts the permission row (no role grant) and is checksum-locked and ordered", () => {
  const dir = "prisma/migrations/20270112010000_order_audit_permission";
  const sql = read(`${dir}/migration.sql`);
  assert.match(sql, /INSERT INTO "rbac_permissions"/);
  assert.match(sql, /ON CONFLICT \("key"\) DO NOTHING/);
  assert.ok(!/role_permissions|rbac_role|UPDATE |DELETE |DROP |ALTER /i.test(sql.replace(/--.*$/gm, "")), "no role grants or destructive SQL");
  const lock = JSON.parse(read("prisma/migration-checksums.json"));
  assert.ok(JSON.stringify(lock).includes("20270112010000_order_audit_permission"));
  const dirs = readdirSync(path.join(root, "prisma/migrations")).filter((d) => /^\d{14}_/.test(d)).sort();
  // 12CF: was "is the LAST migration", which fails on every later migration (12CA onward). The migration only has to exist in the ordered history.
  assert.ok(dirs.includes("20270112010000_order_audit_permission"));
});

test("unauthorized actions: every order route is role+permission guarded; audit routes need orders.audit and sit before ':id'", () => {
  const src = read("src/modules/orders/orders.controller.ts");
  const blocks = src.split(/\n(?=  (?:@Throttle|@Public|@Roles|@RequirePermissions|@ApiBearerAuth|@Get|@Post|@Patch|@Delete))/);
  // rebuild per-handler decorator groups: from the first decorator after a blank line to the method signature
  const handlers = src.split(/\n\s*\n/).filter((b) => /@(Get|Post|Patch|Delete)\(/.test(b));
  assert.ok(handlers.length >= 20);
  for (const h of handlers) {
    if (/@Public\(\)/.test(h) || /\/my\b|'my/.test(h) || /@Get\('my/.test(h)) continue;
    assert.match(h, /@Roles\(/, `unguarded route:\n${h}`);
    assert.match(h, /@RequirePermissions\(/, `no permission on route:\n${h}`);
  }
  const auditRoutes = handlers.filter((h) => /@Get\('(audit\/events|:id\/audit)'\)/.test(h));
  assert.equal(auditRoutes.length, 2);
  for (const h of auditRoutes) assert.match(h, /@RequirePermissions\('orders\.audit'\)/);
  assert.ok(src.indexOf("@Get('audit/events')") < src.indexOf("@Get(':id')"), "audit/events must be declared before :id");
  // the basic history routes did not get narrower or wider
  assert.match(handlers.find((h) => /@Get\(':id\/events'\)/.test(h)), /@RequirePermissions\('orders\.view'\)/);
  // destructive actions keep their own keys
  assert.match(handlers.find((h) => /@Delete\(':id'\)/.test(h)), /'orders\.delete'/);
  assert.match(handlers.find((h) => /@Post\(':id\/restore'\)/.test(h)), /'orders\.restore'/);
});

test("offloading routes still require their own sensitive keys", () => {
  const ctl = read("src/modules/order-offloading/order-offloading.controller.ts");
  assert.match(ctl, /orders\.offload/); assert.match(ctl, /orders\.offload_restore/);
});

test("existing guards for bulk and CRUD are still declared (no test or guard removed)", () => {
  for (const f of ["orders.permissions.spec.ts", "order-crud-authorization.spec.ts", "orders.import-permissions.spec.ts", "order-history.util.spec.ts"]) {
    assert.ok(read(`src/modules/orders/${f}`).length > 500, f);
  }
});

test("a caller-set string source (import platform name) survives run tagging as source.name", async () => {
  await A.runWithOrderAudit({ via: "IMPORT", runId: "b9" }, async () => {
    const d = F.buildOrderEventData(base({ metadata: { source: "Shop X", rowId: "r1" } }));
    assert.deepEqual(d.metadata.source, { via: "IMPORT", runId: "b9", name: "Shop X" });
    assert.equal(d.metadata.rowId, "r1");
  });
  // outside a run nothing is added or changed
  assert.equal(F.buildOrderEventData(base({ metadata: { source: "Shop X" } })).metadata.source, "Shop X");
});

// MINI PHASE 00G: the override label the history UI needs must survive redaction for viewers WITHOUT orders.audit.
test("00G: redactAuditEvent keeps superAdminOverride / previousStatus / invoiceKeptUnchanged, still hides old/new detail", () => {
  const ev = {
    id: "e9",
    metadata: {
      superAdminOverride: true, previousStatus: "SHIPPED", newStatus: "PROCESSING",
      superAdminOverrideEdit: true, invoiceKeptUnchanged: true,
      stockMoves: [{ variationId: "v1", qty: 2 }], totals: { before: { total: 1 }, after: { total: 2 } },
    },
  };
  const red = A.redactAuditEvent(ev);
  assert.equal(red.metadata.superAdminOverride, true);
  assert.equal(red.metadata.previousStatus, "SHIPPED");
  assert.equal(red.metadata.newStatus, "PROCESSING");
  assert.equal(red.metadata.superAdminOverrideEdit, true);
  assert.equal(red.metadata.invoiceKeptUnchanged, true);
  assert.equal(red.metadata.stockMoves, undefined);
  assert.equal(red.metadata.totals, undefined);
  assert.equal(red.metadata.detailRedacted, true);
  for (const k of ["superAdminOverride", "superAdminOverrideEdit", "invoiceKeptUnchanged", "previousStatus"]) {
    assert.ok(!A.AUDIT_DETAIL_KEYS.includes(k), k);
  }
});
