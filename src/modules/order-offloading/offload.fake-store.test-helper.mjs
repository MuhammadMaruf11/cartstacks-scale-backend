// In-memory OffloadStore used only by the offload tests. Transactions snapshot and roll back on error, exactly like a DB.
import { evaluateEligibility } from "./offload.util.ts";

export const clone = (x) => JSON.parse(JSON.stringify(x));

export function makeBundle(n, over = {}) {
  const id = `o-${n}`;
  const old = "2025-01-10T00:00:00.000Z";
  const order = {
    id, orderNumber: `BK-${1000 + n}`, status: "COMPLETED", paymentStatus: "PAID", createdAt: old, updatedAt: old,
    customerId: "u-1", customerName: "Rahim", customerPhone: "01700000000", customerEmail: "r@example.com", shippingAddress: "Dhaka",
    shippingAddressSnapshot: { district: "Dhaka" }, subtotal: "200.00", discountAmount: "0.00", deliveryCharge: "60.00", platformFee: "5.00",
    total: "265.00", platformId: null, storeId: null, couponId: null, deliveryZoneId: null, createdById: null, importSource: null,
    offloadedAt: null, offloadPackageId: null, deletedAt: null, failedDeliveryStatus: null,
  };
  Object.assign(order, over);
  return {
    order,
    items: [
      { id: `${id}-i1`, orderId: id, productId: "p-1", productVariationId: "v-1", campaignId: null, productNameSnapshot: "Shirt", skuSnapshot: "S1", unitPrice: "100.00", quantity: 1, lineTotal: "100.00" },
      { id: `${id}-i2`, orderId: id, productId: "p-2", productVariationId: null, campaignId: null, productNameSnapshot: "Cap", skuSnapshot: "C1", unitPrice: "50.00", quantity: 2, lineTotal: "100.00" },
    ],
    payments: [{ id: `${id}-pay`, orderId: id, gateway: "cod", amount: "265.00", status: "PAID", txnId: `${id}-txn`, createdAt: old }],
    invoice: { id: `${id}-inv`, orderId: id, invoiceNumber: `INV-${n}`, snapshot: { a: 1 }, createdAt: old },
    events: [{ id: `${id}-ev`, orderId: id, type: "CREATED", createdAt: old }],
    customer: { id: "u-1", name: "Rahim", email: "r@example.com", phone: "01700000000" },
    platform: null, store: null, coupon: null, deliveryZone: null,
    productRefs: [{ id: "p-1", name: "Shirt", sku: "S1" }, { id: "p-2", name: "Cap", sku: "C1" }],
    variationRefs: [{ id: "v-1", sku: "S1-M", productId: "p-1" }],
    stockLedger: [], reviews: [], auditLogs: [],
  };
}

export function makeFakeStore(bundles, opts = {}) {
  const db = {
    orders: new Map(bundles.map((b) => [b.order.id, clone(b)])),
    packages: new Map(), entries: [], runs: [], lockedBy: null,
    existing: { products: new Set(["p-1", "p-2"]), variations: new Set(["v-1"]), campaigns: new Set(), users: new Set(["u-1"]), platforms: new Set(), platformKeys: new Set(), stores: new Set(), coupons: new Set(), zones: new Set() },
    failTrimFor: new Set(), failApplyRestoreFor: new Set(), corruptRestoreFor: new Set(), conflicts: [],
  };
  const facts = (id) => {
    const b = db.orders.get(id);
    if (!b) return null;
    return { ...b.order, id, orderNumber: b.order.orderNumber, offloadPackageId: b.order.offloadPackageId, itemCount: b.items.length, importBatchActive: false, bulkJobActive: false };
  };
  const core = (id) => { const b = db.orders.get(id); return clone({ order: b.order, items: b.items, payments: b.payments, invoice: b.invoice }); };
  const snapshot = () => ({ orders: clone([...db.orders]), entries: clone(db.entries) });
  const rollback = (s) => { db.orders = new Map(s.orders); db.entries = s.entries; };

  const tx = {
    lockOrder: async (id) => facts(id),
    loadCore: async (id) => core(id),
    trim: async (id, ctx) => {
      if (db.failTrimFor.has(id)) throw new Error("boom: trim");
      const b = db.orders.get(id);
      b.items = []; b.order.shippingAddressSnapshot = null; b.order.offloadedAt = ctx.now.toISOString(); b.order.offloadPackageId = ctx.packageId; b.order.updatedAt = ctx.now.toISOString();
    },
    getEntry: async (p, o) => db.entries.find((e) => e.packageId === p && e.orderId === o) ?? null,
    patchEntry: async (p, o, patch) => { Object.assign(db.entries.find((e) => e.packageId === p && e.orderId === o), patch); },
    restoreLookups: async (bundle, exists) => ({ ...db.existing, conflicts: exists ? [] : db.conflicts }),
    applyRestore: async (bundle, plan, ctx) => {
      if (db.failApplyRestoreFor.has(bundle.order.id)) throw new Error("boom: restore");
      let b = db.orders.get(bundle.order.id);
      if (!b) { b = clone(bundle); b.items = []; b.payments = []; b.invoice = null; db.orders.set(bundle.order.id, b); b.order = clone(bundle.order); }
      b.items = clone(bundle.items).map((i) => ({ ...i, productVariationId: plan.nullVariationItems.includes(i.id) ? null : i.productVariationId }));
      if (db.corruptRestoreFor.has(bundle.order.id)) b.items[0].unitPrice = "1.00";
      if (plan.mode === "RECREATE") { b.payments = clone(bundle.payments); b.invoice = clone(bundle.invoice); }
      b.order.shippingAddressSnapshot = clone(bundle.order.shippingAddressSnapshot); b.order.offloadedAt = null; b.order.offloadPackageId = null;
    },
  };
  const store = {
    db,
    loadFacts: async (ids) => new Map(ids.map((i) => [i, facts(i)]).filter(([, f]) => f)),
    loadBundles: async (ids) => ids.filter((i) => db.orders.has(i)).map((i) => clone(db.orders.get(i))),
    findAutoCandidates: async (cutoff, limit) => [...db.orders.values()].filter((b) => !b.order.offloadedAt && !b.order.deletedAt && new Date(b.order.createdAt) < cutoff).slice(0, limit).map((b) => b.order.id),
    createPackage: async (r) => { if (opts.failCreatePackage) throw new Error("db down"); db.packages.set(r.id, { ...r }); },
    updatePackage: async (id, patch) => { Object.assign(db.packages.get(id), patch); },
    getPackage: async (id) => (db.packages.has(id) ? { ...db.packages.get(id) } : null),
    createEntries: async (rows) => { if (opts.failCreateEntries) throw new Error("db down"); db.entries.push(...rows.map((r) => ({ ...r }))); },
    listEntries: async (p) => db.entries.filter((e) => e.packageId === p).map((e) => ({ ...e })),
    patchEntry: async (p, o, patch) => { Object.assign(db.entries.find((e) => e.packageId === p && e.orderId === o), patch); },
    transaction: async (fn) => { const s = snapshot(); try { return await fn(tx); } catch (e) { rollback(s); throw e; } },
    recordRun: async (r) => { db.runs.push(r); },
    failStaleBuilding: async (olderThan, excludeIds = []) => {
      const stale = [...db.packages.values()].filter((p) => p.status === "BUILDING" && p.createdAt < olderThan && !excludeIds.includes(p.id));
      for (const p of stale) { p.status = "FAILED"; p.error = "interrupted"; p.finishedAt = new Date(); }
      return stale.map((p) => ({ id: p.id, storageKey: p.storageKey }));
    },
    listFailedWithKeys: async (limit) => [...db.packages.values()].filter((p) => p.status === "FAILED" && p.storageKey).slice(0, limit).map((p) => ({ id: p.id, storageKey: p.storageKey })),
    keyUsedByOther: async (key, exceptId) => [...db.packages.values()].some((p) => p.id !== exceptId && p.storageKey === key && p.status !== "FAILED"),
  };
  return store;
}

export { evaluateEligibility };
