// PHASE 06B backend tests (node:test, native type stripping). Run: npm run test:campaign-delete   (Node 22+, no database, no Nest)
// The delete flow runs against an in-memory "database" holding campaigns, campaign_products, products, order items, orders,
// customers — so "no side effects" is asserted on real data, not on a mock call list.
import test from "node:test";
import assert from "node:assert/strict";
import { CampaignDeleteError, evaluateCampaignDeletion, runCampaignDelete } from "./campaign-delete.core.ts";

const NOW = new Date("2026-12-03T10:00:00.000Z");
const d = (s) => new Date(s);
const live = { isActive: true, startsAt: d("2026-12-01T00:00:00Z"), endsAt: d("2026-12-10T00:00:00Z") };
const upcoming = { isActive: true, startsAt: d("2026-12-20T00:00:00Z"), endsAt: d("2026-12-30T00:00:00Z") };
const expired = { isActive: true, startsAt: d("2026-11-01T00:00:00Z"), endsAt: d("2026-11-10T00:00:00Z") };
const inactive = { isActive: false, startsAt: d("2026-12-01T00:00:00Z"), endsAt: d("2026-12-10T00:00:00Z") };

function makeDb() {
  const db = {
    campaigns: [], campaignProducts: [], products: [{ id: "p1" }, { id: "p2" }, { id: "p3" }],
    orderItems: [], orders: [{ id: "o1" }], customers: [{ id: "u1" }], log: [], failDeleteCampaign: false,
  };
  const port = {
    async transaction(fn) {
      const snap = structuredClone({ campaigns: db.campaigns, campaignProducts: db.campaignProducts });
      const tx = {
        findCampaign: async (id) => db.campaigns.find((c) => c.id === id) ?? null,
        countOrderItems: async (id) => db.orderItems.filter((i) => i.campaignId === id).length,
        productIds: async (id) => db.campaignProducts.filter((r) => r.campaignId === id).map((r) => r.productId),
        deleteCampaignProducts: async (id) => { db.log.push("deleteCampaignProducts:" + id); db.campaignProducts = db.campaignProducts.filter((r) => r.campaignId !== id); },
        deleteCampaign: async (id) => {
          db.log.push("deleteCampaign:" + id);
          if (db.failDeleteCampaign) throw new Error("db failure");
          db.campaigns = db.campaigns.filter((c) => c.id !== id);
        },
      };
      try { return await fn(tx); } catch (e) {
        // rollback
        db.campaigns = snap.campaigns.map((c) => ({ ...c, startsAt: new Date(c.startsAt), endsAt: new Date(c.endsAt) }));
        db.campaignProducts = snap.campaignProducts;
        throw e;
      }
    },
  };
  return { db, port };
}
const seed = (db, id, name, time, productIds = ["p1", "p2"]) => {
  db.campaigns.push({ id, name, ...time });
  for (const p of productIds) db.campaignProducts.push({ campaignId: id, productId: p });
};

// ------------------------------------------------------------ rules (pure)
test("[rule] a live campaign is blocked, and the message names it and says how to proceed", () => {
  const r = evaluateCampaignDeletion({ id: "c", name: "Eid Sale", ...live, orderItemCount: 0 }, NOW);
  assert.equal(r.allowed, false); assert.equal(r.code, "ACTIVE");
  assert.match(r.message, /"Eid Sale"/); assert.match(r.message, /Deactivate/);
});
test("[rule] upcoming, expired and inactive campaigns with no order lines are allowed", () => {
  for (const t of [upcoming, expired, inactive]) {
    assert.deepEqual(evaluateCampaignDeletion({ id: "c", name: "X", ...t, orderItemCount: 0 }, NOW), { allowed: true });
  }
});
test("[rule] order lines block even an expired/inactive campaign, with a singular/plural message", () => {
  const one = evaluateCampaignDeletion({ id: "c", name: "Old", ...expired, orderItemCount: 1 }, NOW);
  assert.equal(one.code, "HAS_ORDERS"); assert.match(one.message, /1 order line was priced/);
  const many = evaluateCampaignDeletion({ id: "c", name: "Old", ...inactive, orderItemCount: 7 }, NOW);
  assert.match(many.message, /7 order lines were priced/); assert.match(many.message, /inactive instead/);
});
test("[rule] live wins over has-orders (the first thing to fix is reported)", () => {
  assert.equal(evaluateCampaignDeletion({ id: "c", name: "X", ...live, orderItemCount: 3 }, NOW).code, "ACTIVE");
});
test("[rule] an active flag with a window that already ended counts as Expired, not live", () => {
  assert.equal(evaluateCampaignDeletion({ id: "c", name: "X", ...expired, orderItemCount: 0 }, NOW).allowed, true);
});

// ------------------------------------------------------------ flow (in-memory db)
test("[safe delete] removes the campaign and ONLY its own product links; products/orders/customers/other campaigns untouched", async () => {
  const { db, port } = makeDb();
  seed(db, "c1", "Expired One", expired, ["p1", "p2"]);
  seed(db, "c2", "Other", upcoming, ["p2", "p3"]);
  const r = await runCampaignDelete(port, "c1", NOW);
  assert.deepEqual(r, { id: "c1", name: "Expired One", productIds: ["p1", "p2"], unlinkedProducts: 2 });
  assert.deepEqual(db.campaigns.map((c) => c.id), ["c2"]);
  assert.deepEqual(db.campaignProducts, [{ campaignId: "c2", productId: "p2" }, { campaignId: "c2", productId: "p3" }]);
  assert.equal(db.products.length, 3); assert.equal(db.orders.length, 1); assert.equal(db.customers.length, 1);
  assert.deepEqual(db.log, ["deleteCampaignProducts:c1", "deleteCampaign:c1"]);
});
test("[safe delete] a campaign with no products can be deleted", async () => {
  const { db, port } = makeDb(); seed(db, "c1", "Empty", inactive, []);
  const r = await runCampaignDelete(port, "c1", NOW);
  assert.equal(r.unlinkedProducts, 0); assert.equal(db.campaigns.length, 0);
});
test("[blocked] live campaign: nothing is deleted, error code ACTIVE", async () => {
  const { db, port } = makeDb(); seed(db, "c1", "Live", live);
  await assert.rejects(runCampaignDelete(port, "c1", NOW), (e) => e instanceof CampaignDeleteError && e.code === "ACTIVE");
  assert.equal(db.campaigns.length, 1); assert.equal(db.campaignProducts.length, 2); assert.deepEqual(db.log, []);
});
test("[linked-record protection] campaign with order lines: nothing deleted, order lines keep their campaignId", async () => {
  const { db, port } = makeDb(); seed(db, "c1", "Sold", expired);
  db.orderItems.push({ id: "i1", campaignId: "c1" }, { id: "i2", campaignId: "c1" }, { id: "i3", campaignId: null });
  await assert.rejects(runCampaignDelete(port, "c1", NOW), (e) => e.code === "HAS_ORDERS" && /2 order lines/.test(e.message));
  assert.equal(db.campaigns.length, 1); assert.equal(db.campaignProducts.length, 2); assert.deepEqual(db.log, []);
  assert.deepEqual(db.orderItems.map((i) => i.campaignId), ["c1", "c1", null]);
});
test("[linked-record protection] order lines of ANOTHER campaign do not block this one", async () => {
  const { db, port } = makeDb(); seed(db, "c1", "Clean", expired); seed(db, "c2", "Sold", expired, ["p3"]);
  db.orderItems.push({ id: "i1", campaignId: "c2" });
  await runCampaignDelete(port, "c1", NOW);
  assert.deepEqual(db.campaigns.map((c) => c.id), ["c2"]); assert.equal(db.orderItems.length, 1);
});
test("[not found] unknown id -> NOT_FOUND, nothing changes", async () => {
  const { db, port } = makeDb(); seed(db, "c1", "A", expired);
  await assert.rejects(runCampaignDelete(port, "nope", NOW), (e) => e.code === "NOT_FOUND");
  assert.equal(db.campaigns.length, 1);
});
test("[re-check] facts are read inside the transaction: the same campaign is deletable while upcoming but refused once it has gone live", async () => {
  const early = makeDb(); seed(early.db, "c1", "Was upcoming", upcoming);
  await runCampaignDelete(early.port, "c1", d("2026-12-01T00:00:00Z")); // before startsAt -> Upcoming -> allowed
  assert.equal(early.db.campaigns.length, 0);
  const late = makeDb(); seed(late.db, "c1", "Was upcoming", upcoming);
  await assert.rejects(runCampaignDelete(late.port, "c1", d("2026-12-25T00:00:00Z")), (e) => e.code === "ACTIVE"); // inside the window
  assert.equal(late.db.campaigns.length, 1);
});
test("[rollback] a failure while deleting the campaign row restores the product links", async () => {
  const { db, port } = makeDb(); seed(db, "c1", "A", expired); db.failDeleteCampaign = true;
  await assert.rejects(runCampaignDelete(port, "c1", NOW), /db failure/);
  assert.equal(db.campaigns.length, 1); assert.equal(db.campaignProducts.length, 2);
});
test("[idempotence] deleting twice: second call is NOT_FOUND, never touches anything else", async () => {
  const { db, port } = makeDb(); seed(db, "c1", "A", expired); seed(db, "c2", "B", expired);
  await runCampaignDelete(port, "c1", NOW);
  await assert.rejects(runCampaignDelete(port, "c1", NOW), (e) => e.code === "NOT_FOUND");
  assert.deepEqual(db.campaigns.map((c) => c.id), ["c2"]);
});
