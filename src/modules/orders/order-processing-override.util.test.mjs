// MINI PHASE 00G - pure tests of the Super Admin "move to Processing" override rules (plain node:test; no Nest / Prisma / database).
//   node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/orders/order-processing-override.util.test.mjs
// KIND: executed with real Node against the real util files. The concurrency / lifecycle blocks use a tiny in-memory model of an
// order + its status events (the same compare-and-swap shape updateStatus() uses); they prove the RULES, not Postgres row locking.
import test from "node:test";
import assert from "node:assert/strict";
import {
  PROCESSING_OVERRIDE_EVENT_NOTE,
  buildOverrideEventMetadata,
  buildProcessingOverrideState,
  decideProcessingOverride,
  invoiceBlocksItemsEdit,
  isOverrideWindowOpen,
  isProcessingOverrideEvent,
  itemsEditStatusGate,
} from "./order-processing-override.util.ts";
import { ALLOWED_STATUS_TRANSITIONS, ORDER_STATUSES, stockEffectOfStatusChange } from "./order-stock-policy.util.ts";

const OVERRIDE_EVENT = (extra = {}) => ({ type: "STATUS_CHANGED", fromStatus: "CANCELLED", toStatus: "PROCESSING", metadata: { superAdminOverride: true, previousStatus: "CANCELLED", newStatus: "PROCESSING" }, ...extra });
const NORMAL_PROCESSING_EVENT = { type: "STATUS_CHANGED", fromStatus: "CONFIRMED", toStatus: "PROCESSING", metadata: { stock: "NONE" } };
const NON_PROCESSING = ORDER_STATUSES.filter((s) => s !== "PROCESSING");

test("the override note is the fixed text, never user supplied", () => {
  assert.equal(PROCESSING_OVERRIDE_EVENT_NOTE, "Super Admin override to Processing");
});

// ---------- isProcessingOverrideEvent ----------
test("only a STATUS_CHANGED into PROCESSING flagged superAdminOverride === true is an override event", () => {
  assert.equal(isProcessingOverrideEvent(OVERRIDE_EVENT()), true);
  assert.equal(isProcessingOverrideEvent(NORMAL_PROCESSING_EVENT), false);
  assert.equal(isProcessingOverrideEvent(OVERRIDE_EVENT({ type: "ITEMS_EDITED" })), false, "wrong event type");
  assert.equal(isProcessingOverrideEvent(OVERRIDE_EVENT({ toStatus: "SHIPPED" })), false, "the override can only target PROCESSING");
  assert.equal(isProcessingOverrideEvent(null), false);
  assert.equal(isProcessingOverrideEvent(undefined), false);
});
test("a malformed or truthy-but-not-true flag never counts", () => {
  for (const metadata of [null, undefined, "superAdminOverride", 1, [], [true], {}, { superAdminOverride: "true" }, { superAdminOverride: 1 }, { superAdminOverride: false }]) {
    assert.equal(isProcessingOverrideEvent(OVERRIDE_EVENT({ metadata })), false, JSON.stringify(metadata));
  }
});

// ---------- isOverrideWindowOpen ----------
test("window: open only while PROCESSING AND the latest status event is the override", () => {
  assert.equal(isOverrideWindowOpen("PROCESSING", OVERRIDE_EVENT()), true);
});
test("window: a NORMAL move to PROCESSING does NOT open it", () => {
  assert.equal(isOverrideWindowOpen("PROCESSING", NORMAL_PROCESSING_EVENT), false);
  assert.equal(isOverrideWindowOpen("PROCESSING", null), false, "no status event at all");
  assert.equal(isOverrideWindowOpen("PROCESSING", undefined), false);
});
test("window: any status other than PROCESSING is closed even if the latest event is an override event", () => {
  for (const s of NON_PROCESSING) assert.equal(isOverrideWindowOpen(s, OVERRIDE_EVENT()), false, s);
  assert.equal(isOverrideWindowOpen(null, OVERRIDE_EVENT()), false);
  assert.equal(isOverrideWindowOpen(undefined, OVERRIDE_EVENT()), false);
});
test("window: a later status change closes it (the latest event is no longer the override)", () => {
  const later = { type: "STATUS_CHANGED", fromStatus: "PROCESSING", toStatus: "READY_TO_SHIP", metadata: { stock: "NONE" } };
  assert.equal(isOverrideWindowOpen("READY_TO_SHIP", later), false);
  // even if the order came back to PROCESSING the normal way, the latest event is that normal move
  assert.equal(isOverrideWindowOpen("PROCESSING", { type: "STATUS_CHANGED", fromStatus: "READY_TO_SHIP", toStatus: "PROCESSING", metadata: {} }), false);
});

// ---------- decideProcessingOverride: every status x every actor ----------
test("verdict: a Super Admin may move EVERY non-Processing status to Processing", () => {
  for (const status of NON_PROCESSING) {
    assert.deepEqual(decideProcessingOverride({ status, actorIsSuperAdmin: true, windowOpen: false }), { ok: true, kind: "MOVE" }, status);
  }
  assert.equal(NON_PROCESSING.length, 9);
});
test("verdict: a non-Super-Admin is refused for EVERY status, whatever the window says", () => {
  for (const status of ORDER_STATUSES) {
    for (const windowOpen of [false, true]) {
      const v = decideProcessingOverride({ status, actorIsSuperAdmin: false, windowOpen });
      assert.equal(v.ok, false, `${status}/${windowOpen}`);
      assert.equal(v.code, "NOT_SUPER_ADMIN");
    }
  }
});
test("verdict: the actor check wins over every other refusal (a non-Super-Admin learns nothing about the order)", () => {
  const v = decideProcessingOverride({ status: "PROCESSING", deleted: true, actorIsSuperAdmin: false, windowOpen: false });
  assert.equal(v.code, "NOT_SUPER_ADMIN");
});
test("verdict: a deleted order is refused for a Super Admin", () => {
  for (const status of ORDER_STATUSES) {
    const v = decideProcessingOverride({ status, deleted: true, actorIsSuperAdmin: true, windowOpen: false });
    assert.equal(v.ok, false, status);
    assert.equal(v.code, "ORDER_DELETED");
  }
});
test("verdict: an order already Processing the ordinary way is refused (409 class); an already-unlocked one is a harmless no-op", () => {
  const refused = decideProcessingOverride({ status: "PROCESSING", actorIsSuperAdmin: true, windowOpen: false });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "ALREADY_PROCESSING");
  assert.deepEqual(decideProcessingOverride({ status: "PROCESSING", actorIsSuperAdmin: true, windowOpen: true }), { ok: true, kind: "ALREADY_UNLOCKED" });
});

// ---------- itemsEditStatusGate ----------
test("edit gate: PENDING stays editable for everyone, exactly as before 00G", () => {
  for (const actorIsSuperAdmin of [false, true]) for (const windowOpen of [false, true]) {
    assert.deepEqual(itemsEditStatusGate({ status: "PENDING", actorIsSuperAdmin, windowOpen }), { allowed: true, viaOverride: false });
  }
});
test("edit gate: PROCESSING is editable for a Super Admin with or without an override window", () => {
  assert.deepEqual(itemsEditStatusGate({ status: "PROCESSING", actorIsSuperAdmin: true, windowOpen: true }), { allowed: true, viaOverride: true });
  assert.deepEqual(itemsEditStatusGate({ status: "PROCESSING", actorIsSuperAdmin: true, windowOpen: false }), { allowed: true, viaOverride: true });
});
test("edit gate: an ordinary PROCESSING order stays locked for Admin and Staff", () => {
  const g = itemsEditStatusGate({ status: "PROCESSING", actorIsSuperAdmin: false, windowOpen: false });
  assert.equal(g.allowed, false);
  assert.equal(g.viaOverride, false);
  assert.match(g.reason, /PENDING.*PROCESSING/);
});
test("edit gate: the processing edit gate remains Super Admin only", () => {
  assert.equal(itemsEditStatusGate({ status: "PROCESSING", actorIsSuperAdmin: true, windowOpen: false }).allowed, true);
  assert.equal(itemsEditStatusGate({ status: "PROCESSING", actorIsSuperAdmin: false, windowOpen: true }).allowed, false);
  assert.equal(itemsEditStatusGate({ status: "PROCESSING", actorIsSuperAdmin: false, windowOpen: false }).allowed, false);
});
test("edit gate: no other status is ever unlocked, even for a Super Admin with windowOpen=true", () => {
  for (const status of ORDER_STATUSES.filter((s) => s !== "PENDING" && s !== "PROCESSING")) {
    const g = itemsEditStatusGate({ status, actorIsSuperAdmin: true, windowOpen: true });
    assert.equal(g.allowed, false, status);
    assert.equal(g.reason, `Items can only be edited while the order is PENDING (this order is ${status})`);
  }
});

// ---------- invoice rule ----------
test("invoice rule: an issued invoice blocks the edit unless it is an override edit; no invoice never blocks", () => {
  assert.equal(invoiceBlocksItemsEdit({ hasInvoice: true, viaOverride: false }), true);
  assert.equal(invoiceBlocksItemsEdit({ hasInvoice: true, viaOverride: true }), false);
  assert.equal(invoiceBlocksItemsEdit({ hasInvoice: false, viaOverride: false }), false);
  assert.equal(invoiceBlocksItemsEdit({ hasInvoice: false, viaOverride: true }), false);
});

// ---------- metadata / state ----------
test("override event metadata carries the flag, previous and new status", () => {
  assert.deepEqual(buildOverrideEventMetadata({ previousStatus: "RETURNED" }), { superAdminOverride: true, previousStatus: "RETURNED", newStatus: "PROCESSING" });
  // and what it builds is recognised as an override event by the window rule
  assert.equal(isOverrideWindowOpen("PROCESSING", { type: "STATUS_CHANGED", toStatus: "PROCESSING", metadata: buildOverrideEventMetadata({ previousStatus: "RETURNED" }) }), true);
});
test("state: eligible order (not Processing) -> canOverride, nothing unlocked", () => {
  const s = buildProcessingOverrideState({ orderId: "o1", status: "CANCELLED", latestStatusEvent: { type: "STATUS_CHANGED", toStatus: "CANCELLED", metadata: {} } });
  assert.deepEqual(s, { orderId: "o1", status: "CANCELLED", canOverride: true, editUnlocked: false, unlockedAt: null, unlockedFromStatus: null });
});
test("state: ordinary Processing -> cannot override, not unlocked", () => {
  const s = buildProcessingOverrideState({ orderId: "o1", status: "PROCESSING", latestStatusEvent: NORMAL_PROCESSING_EVENT });
  assert.equal(s.canOverride, false);
  assert.equal(s.editUnlocked, false);
  assert.equal(s.unlockedAt, null);
});
test("state: override window open -> editUnlocked with timestamp and previous status", () => {
  const at = new Date("2026-12-01T10:20:30.000Z");
  const s = buildProcessingOverrideState({ orderId: "o1", status: "PROCESSING", latestStatusEvent: OVERRIDE_EVENT({ createdAt: at }) });
  assert.deepEqual(s, { orderId: "o1", status: "PROCESSING", canOverride: false, editUnlocked: true, unlockedAt: "2026-12-01T10:20:30.000Z", unlockedFromStatus: "CANCELLED" });
  const asString = buildProcessingOverrideState({ orderId: "o1", status: "PROCESSING", latestStatusEvent: OVERRIDE_EVENT({ createdAt: at.toISOString() }) });
  assert.equal(asString.unlockedAt, at.toISOString());
});
test("state: an override event that is no longer the latest (status moved on) reports locked and hides timestamp / origin", () => {
  const s = buildProcessingOverrideState({ orderId: "o1", status: "READY_TO_SHIP", latestStatusEvent: { type: "STATUS_CHANGED", fromStatus: "PROCESSING", toStatus: "READY_TO_SHIP", metadata: {}, createdAt: new Date() } });
  assert.equal(s.editUnlocked, false);
  assert.equal(s.unlockedAt, null);
  assert.equal(s.unlockedFromStatus, null);
  assert.equal(s.canOverride, true);
});

// ---------- the override does not widen the ordinary transition table ----------
test("the ordinary transition table permits Pending -> Processing and retains separate override-only transitions", () => {
  const into = ORDER_STATUSES.filter((from) => ALLOWED_STATUS_TRANSITIONS[from].includes("PROCESSING"));
  assert.ok(into.length < NON_PROCESSING.length, `ordinary table reaches PROCESSING from ${into.join(", ")} only`);
  assert.ok(into.includes("PENDING"), "PENDING -> PROCESSING is an ordinary move");
});

// ---------- stock: reopening through the override uses the one stock rule ----------
test("stock: leaving Cancelled / Returned / Failed delivery for PROCESSING deducts (once); every other origin moves no stock", () => {
  for (const from of ["CANCELLED", "RETURNED", "FAILED_DELIVERY"]) assert.equal(stockEffectOfStatusChange(from, "PROCESSING"), "DEDUCT", from);
  for (const from of ["PENDING", "CONFIRMED", "READY_TO_SHIP", "SHIPPED", "COMPLETED", "REFUNDED"]) assert.equal(stockEffectOfStatusChange(from, "PROCESSING"), "NONE", from);
});
test("stock: an imported (stock-neutral) order never moves stock through the override", () => {
  for (const from of NON_PROCESSING) assert.equal(stockEffectOfStatusChange(from, "PROCESSING", { stockNeutral: true }), "NEUTRAL", from);
});
test("stock: a later move out of PROCESSING never deducts a second time", () => {
  for (const to of ["READY_TO_SHIP", "CONFIRMED", "REFUNDED"]) assert.equal(stockEffectOfStatusChange("PROCESSING", to), "NONE", to);
  assert.equal(stockEffectOfStatusChange("PROCESSING", "CANCELLED"), "RESTORE", "cancelling restores what the override re-deducted");
});

// ---------- lifecycle + concurrency model ----------
function makeOrder(status) {
  const state = { status, events: [] };
  let seq = 0;
  // the compare-and-swap of updateStatus(): the write applies only if the status is still the one that was read
  const move = async (from, to, override) => {
    await new Promise((r) => setImmediate(r)); // let concurrent callers interleave
    if (state.status !== from) return { count: 0 };
    state.status = to;
    state.events.push({ id: ++seq, type: "STATUS_CHANGED", fromStatus: from, toStatus: to, metadata: override ? buildOverrideEventMetadata({ previousStatus: from }) : {} });
    return { count: 1 };
  };
  const latest = () => state.events.at(-1) ?? null;
  const overrideRequest = async (actorIsSuperAdmin) => {
    const read = state.status;
    const verdict = decideProcessingOverride({ status: read, actorIsSuperAdmin, windowOpen: isOverrideWindowOpen(read, latest()) });
    if (!verdict.ok) return { refused: verdict.code };
    if (verdict.kind === "ALREADY_UNLOCKED") return { noop: true };
    const { count } = await move(read, "PROCESSING", true);
    return count ? { moved: true } : { conflict: true };
  };
  return { state, move, latest, overrideRequest };
}

test("lifecycle: normal move to PROCESSING keeps the window closed; override opens it; a later status change closes it", async () => {
  const o = makeOrder("CONFIRMED");
  await o.move("CONFIRMED", "PROCESSING", false);
  assert.equal(isOverrideWindowOpen(o.state.status, o.latest()), false, "ordinary Processing is locked");
  await o.move("PROCESSING", "READY_TO_SHIP", false);
  await o.move("READY_TO_SHIP", "SHIPPED", false);
  assert.deepEqual(await o.overrideRequest(true), { moved: true });
  assert.equal(isOverrideWindowOpen(o.state.status, o.latest()), true, "override opened the window");
  await o.move("PROCESSING", "READY_TO_SHIP", false);
  assert.equal(isOverrideWindowOpen(o.state.status, o.latest()), false, "later status change closed it");
  await o.move("READY_TO_SHIP", "PROCESSING", false);
  assert.equal(isOverrideWindowOpen(o.state.status, o.latest()), false, "coming back to Processing normally does NOT reopen it");
});
test("repeated override requests: the first moves, the rest are no-ops and exactly ONE override event exists", async () => {
  const o = makeOrder("CANCELLED");
  assert.deepEqual(await o.overrideRequest(true), { moved: true });
  assert.deepEqual(await o.overrideRequest(true), { noop: true });
  assert.deepEqual(await o.overrideRequest(true), { noop: true });
  assert.equal(o.state.events.filter(isProcessingOverrideEvent).length, 1);
});
test("concurrent override requests (double click): never two moves; the loser is a conflict or a no-op, never a second event", async () => {
  for (const start of ["CANCELLED", "RETURNED", "FAILED_DELIVERY", "COMPLETED", "PENDING"]) {
    const o = makeOrder(start);
    const results = await Promise.all([o.overrideRequest(true), o.overrideRequest(true), o.overrideRequest(true)]);
    assert.equal(results.filter((r) => r.moved).length, 1, `${start}: exactly one winner`);
    assert.ok(results.every((r) => r.moved || r.conflict || r.noop), start);
    assert.equal(o.state.events.filter(isProcessingOverrideEvent).length, 1, `${start}: one override event`);
    assert.equal(o.state.status, "PROCESSING");
  }
});
test("override racing a normal status change: whichever commits first wins, the other is refused/conflicts, never both", async () => {
  const o = makeOrder("CANCELLED");
  const [a, b] = await Promise.all([o.overrideRequest(true), o.move("CANCELLED", "PENDING", false)]);
  assert.equal([a.moved === true, b.count === 1].filter(Boolean).length, 1);
});
test("concurrent unauthorized requests never move the order", async () => {
  const o = makeOrder("CANCELLED");
  const results = await Promise.all([o.overrideRequest(false), o.overrideRequest(false)]);
  assert.ok(results.every((r) => r.refused === "NOT_SUPER_ADMIN"));
  assert.equal(o.state.status, "CANCELLED");
  assert.equal(o.state.events.length, 0);
});
