// MINI PHASE 05 - Customer Order History: identity rules, filters, pagination, RBAC wiring (plain node:test; no Nest / Prisma / DB).
//   npm run test:customer-history
// The SQL half of the identity rules (order_phone_key + the matching query + the index) is verified against a real PostgreSQL by
// scripts/test-customer-order-history.sql; this file locks the TypeScript twin to the SAME cases and tests everything above SQL.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
const K = await import("./customer-phone-key.ts");
const C = await import("./customer-order-history.core.ts");
const root = process.cwd();
const read = (p) => readFileSync(path.join(root, p), "utf8");

// ------------------------------------------------------------------------------------------------ phone key
test("orderPhoneKey: every spelling of one Bangladeshi mobile collapses to one key", () => {
  for (const raw of ["01712345678", "+8801712345678", "8801712345678", "017-1234 5678", "+880 1712-345678", "008801712345678", "+880 01712345678", "(017) 12345678"]) {
    assert.equal(K.orderPhoneKey(raw), "8801712345678", raw);
  }
  assert.equal(K.orderPhoneKey("01611111111"), "8801611111111");
  // conservative on purpose: a number typed WITHOUT its leading 0 is kept as typed, never guessed into a BD mobile (a wrong guess could merge two customers)
  assert.equal(K.orderPhoneKey("1712345678"), "1712345678");
  assert.notEqual(K.orderPhoneKey("1712345678"), K.orderPhoneKey("01712345678"));
});

test("orderPhoneKey: different people never collide; unusable numbers are never an identity", () => {
  assert.notEqual(K.orderPhoneKey("01712345678"), K.orderPhoneKey("01611111111"));
  assert.notEqual(K.orderPhoneKey("+1 (415) 555-2671"), K.orderPhoneKey("+44 7700 900123"));
  assert.equal(K.orderPhoneKey("+1 (415) 555-2671"), K.orderPhoneKey("14155552671"));
  for (const bad of ["12345", "", null, undefined, "call me", {}, "0171"]) assert.equal(K.orderPhoneKey(bad), null, String(bad));
  assert.equal(K.samePhone("12345", "12345"), false, "two orders with the same too-short phone are NOT the same customer");
  assert.equal(K.samePhone("01712345678", "+880 1712 345678"), true);
});

test("PARITY: the TypeScript key equals the SQL function on every case of the PostgreSQL test", () => {
  const sql = read("scripts/test-customer-order-history.sql");
  const cases = [...sql.matchAll(/expect_key\('([^']*)',\s*(NULL|'([^']*)')\)/g)].map((m) => [m[1], m[2] === "NULL" ? null : m[3]]);
  const sqlNullInput = /expect_key\(NULL,\s*NULL\)/.test(sql);
  assert.ok(cases.length >= 15, `expected the SQL test to list >=15 key cases, found ${cases.length}`);
  for (const [raw, want] of cases) assert.equal(K.orderPhoneKey(raw), want, `TS vs SQL for ${JSON.stringify(raw)}`);
  assert.ok(sqlNullInput);
  assert.equal(K.orderPhoneKey(null), null);
});

// ------------------------------------------------------------------------------------------------ fake store (same semantics as the Prisma store)
// customers: Rahim (account u1; phones 01712345678 in several spellings + a second number 01899999999), another "Rahim Uddin" with
// a different phone, guests with unusable phones, and orders that must stay hidden (soft-deleted / offloaded).
function makeStore(extra = []) {
  const T = (d) => new Date(`2026-0${d}-10T10:00:00Z`).toISOString();
  const rows = [
    { id: "o1", orderNumber: "ORD-1", customerId: "u1", customerName: "Rahim Uddin", customerPhone: "01712345678", status: "COMPLETED", paymentStatus: "PAID", total: 1200, createdAt: T(1) },
    { id: "o2", orderNumber: "ORD-2", customerId: "u1", customerName: "Rahim Uddin", customerPhone: "+8801712345678", status: "COMPLETED", paymentStatus: "PAID", total: 800, createdAt: T(2) },
    { id: "o3", orderNumber: "ORD-3", customerId: null, customerName: "R. Uddin", customerPhone: "017-1234 5678", status: "FAILED_DELIVERY", failedDeliveryStatus: "PENDING", paymentStatus: "UNPAID", total: 500, createdAt: T(3) },
    { id: "o4", orderNumber: "ORD-4", customerId: "u1", customerName: "Rahim Uddin", customerPhone: "01899999999", status: "CANCELLED", paymentStatus: "UNPAID", total: 300, createdAt: T(4) },
    { id: "o5", orderNumber: "ORD-5", customerId: null, customerName: "Rahim Uddin", customerPhone: "8801712345678", status: "PENDING", paymentStatus: "UNPAID", total: 100, createdAt: T(5), deletedAt: "x" },
    { id: "o6", orderNumber: "ORD-6", customerId: null, customerName: "Rahim Uddin", customerPhone: "01712345678", status: "PENDING", paymentStatus: "UNPAID", total: 100, createdAt: T(6), offloadedAt: "x" },
    { id: "o7", orderNumber: "ORD-7", customerId: null, customerName: "Rahim", customerPhone: "008801712345678", status: "SHIPPED", paymentStatus: "UNPAID", total: 700, createdAt: T(7) },
    { id: "b1", orderNumber: "ORD-B1", customerId: null, customerName: "Rahim Uddin", customerPhone: "01611111111", status: "COMPLETED", paymentStatus: "PAID", total: 50, createdAt: T(8) },
    { id: "b2", orderNumber: "ORD-B2", customerId: null, customerName: "Rahim Uddin", customerPhone: "+8801611111111", status: "FAILED_DELIVERY", paymentStatus: "UNPAID", total: 60, createdAt: T(9) },
    { id: "s1", orderNumber: "ORD-S1", customerId: null, customerName: "Karim", customerPhone: "12345", status: "PENDING", paymentStatus: "UNPAID", total: 10, createdAt: T(1) },
    { id: "s2", orderNumber: "ORD-S2", customerId: null, customerName: "Salma", customerPhone: "12345", status: "PENDING", paymentStatus: "UNPAID", total: 10, createdAt: T(2) },
    ...extra,
  ];
  const live = (r) => !r.deletedAt && !r.offloadedAt;
  const calls = { findMatches: [], findPage: [], countByStatus: [] };
  const store = {
    calls,
    async findAnchor(key) {
      const r = rows.find((x) => live(x) && (x.id === key || x.orderNumber === key));
      return r ? { id: r.id, orderNumber: r.orderNumber, customerId: r.customerId, customerName: r.customerName, customerPhone: r.customerPhone } : null;
    },
    async findMatches(args) {
      calls.findMatches.push(args);
      return rows
        .filter(live)
        .map((r) => ({ r, byAccount: !!args.customerId && r.customerId === args.customerId, byPhone: !!args.phoneKey && K.orderPhoneKey(r.customerPhone) === args.phoneKey }))
        .filter((m) => m.byAccount || m.byPhone)
        .sort((a, b) => (a.r.createdAt < b.r.createdAt ? 1 : -1))
        .slice(0, args.limit)
        .map((m) => ({ id: m.r.id, byAccount: m.byAccount, byPhone: m.byPhone }));
    },
    async findPage({ ids, query, skip, take }) {
      calls.findPage.push({ ids, query, skip, take });
      let list = rows.filter((r) => live(r) && ids.includes(r.id));
      if (query.status) list = list.filter((r) => r.status === query.status);
      if (query.paymentStatus) list = list.filter((r) => r.paymentStatus === query.paymentStatus);
      if (query.dateFrom) list = list.filter((r) => r.createdAt >= new Date(query.dateFrom).toISOString());
      if (query.search) list = list.filter((r) => r.orderNumber.toLowerCase().includes(query.search.toLowerCase()));
      const dir = query.sortOrder === "asc" ? 1 : -1;
      const key = ["total", "orderNumber", "status"].includes(query.sortBy) ? query.sortBy : "createdAt";
      list.sort((a, b) => (a[key] < b[key] ? -dir : a[key] > b[key] ? dir : 0));
      return { rows: list.slice(skip, skip + take).map((r) => ({ ...r })), total: list.length };
    },
    // exact aggregate over the WHOLE identity (mirrors the SQL GROUP BY): receives the identity, never an id list, never capped
    async countByStatus(args) {
      calls.countByStatus.push(args);
      const out = {};
      for (const r of rows) {
        if (!live(r)) continue;
        const hit = args.customerId || args.phoneKey
          ? (!!args.customerId && r.customerId === args.customerId) || (!!args.phoneKey && K.orderPhoneKey(r.customerPhone) === args.phoneKey)
          : r.id === args.anchorId;
        if (hit) out[r.status] = (out[r.status] ?? 0) + 1;
      }
      return out;
    },
  };
  return store;
}
const ids = (res) => res.data.map((r) => r.id).sort();

// ------------------------------------------------------------------------------------------------ identity
test("history of a registered customer: account + every phone spelling + the account's other phone; hidden orders never appear", async () => {
  const res = await C.getCustomerOrderHistory(makeStore(), "o1", { limit: 100 });
  assert.deepEqual(ids(res), ["o1", "o2", "o3", "o4", "o7"]);          // o5 soft-deleted, o6 offloaded
  const by = Object.fromEntries(res.data.map((r) => [r.id, r.matchedBy]));
  assert.deepEqual(by, { o1: "ACCOUNT_AND_PHONE", o2: "ACCOUNT_AND_PHONE", o3: "PHONE", o4: "ACCOUNT", o7: "PHONE" });
  assert.equal(res.summary.identity.basis, "ACCOUNT_AND_PHONE");
  assert.equal(res.meta.total, 5);
});

test("a different customer with the SAME NAME and another phone is never mixed in (name is not an identity)", async () => {
  const store = makeStore();
  const rahim = await C.getCustomerOrderHistory(store, "o1", { limit: 100 });
  assert.ok(!ids(rahim).includes("b1") && !ids(rahim).includes("b2"));
  const other = await C.getCustomerOrderHistory(store, "b1", { limit: 100 });
  assert.deepEqual(ids(other), ["b1", "b2"]);
  // the store is only ever asked about account + phone key - the name is not even passed
  for (const c of store.calls.findMatches) assert.deepEqual(Object.keys(c).sort(), ["customerId", "limit", "phoneKey"]);
});

test("a guest order matches by phone only; the account's order with ANOTHER phone is not pulled in from the guest side", async () => {
  const res = await C.getCustomerOrderHistory(makeStore(), "o3", { limit: 100 });
  assert.deepEqual(ids(res), ["o1", "o2", "o3", "o7"]);
  assert.equal(res.summary.identity.basis, "PHONE");
  assert.equal(res.summary.customer.registered, false);
});

test("an order whose phone is unusable and has no account shows ONLY itself (two people typing '12345' are not one customer)", async () => {
  const store = makeStore();
  const res = await C.getCustomerOrderHistory(store, "s1", {});
  assert.deepEqual(ids(res), ["s1"]);
  assert.equal(res.summary.identity.basis, "NONE");
  assert.equal(res.summary.identity.phoneUsable, false);
  assert.equal(store.calls.findMatches.length, 0, "no identity => no lookup that could match strangers");
  assert.equal(res.data[0].matchedBy, "THIS_ORDER_ONLY");
});

test("the anchor can be given as an order NUMBER; hidden / unknown anchors are 404 (same visibility as GET /orders/:id)", async () => {
  const ok = await C.getCustomerOrderSummary(makeStore(), "ORD-1");
  assert.equal(ok.anchorOrderId, "o1");
  for (const bad of ["o5" /* deleted */, "o6" /* offloaded */, "nope", "", "   "]) {
    await assert.rejects(() => C.getCustomerOrderSummary(makeStore(), bad), (e) => e instanceof C.CustomerHistoryError && e.code === "NOT_FOUND", bad);
    await assert.rejects(() => C.getCustomerOrderHistory(makeStore(), bad, {}), (e) => e.code === "NOT_FOUND", bad);
  }
});

// ------------------------------------------------------------------------------------------------ AUDIT FIX: exact totals beyond the list cap
// Builds `n` orders for one identity with a known status mix; `phone` / `account` decide how each order matches.
function bulk(prefix, n, mix, { customerId = null, phone, createdAt = "2026-05-10T10:00:00.000Z" }) {
  const statuses = Object.entries(mix).flatMap(([st, count]) => Array(count).fill(st));
  assert.equal(statuses.length, n);
  return statuses.map((status, i) => ({
    id: `${prefix}${i}`, orderNumber: `ORD-${prefix}${i}`, customerId, customerName: "Big", customerPhone: phone,
    status, paymentStatus: "UNPAID", total: 1, createdAt,
  }));
}

test("REGRESSION >5,000 orders: summary totals are EXACT (delivered / failed delivery / all), the cap only limits the detail list", async () => {
  // registered customer u9: 5,200 orders on phone A + 400 on the account with ANOTHER phone + 300 guest orders on phone A
  const onPhone = bulk("a", 5200, { COMPLETED: 3000, FAILED_DELIVERY: 1200, PENDING: 700, CANCELLED: 300 }, { customerId: "u9", phone: "01911111111" });
  const acctOnly = bulk("b", 400, { COMPLETED: 250, FAILED_DELIVERY: 100, RETURNED: 50 }, { customerId: "u9", phone: "01822222222" });
  const guest = bulk("c", 300, { COMPLETED: 100, FAILED_DELIVERY: 150, SHIPPED: 50 }, { phone: "+880 1911-111111" });
  // must NOT be counted: soft-deleted, offloaded, and another customer with the SAME NAME on a different phone
  const hidden = [
    ...bulk("d", 40, { COMPLETED: 40 }, { customerId: "u9", phone: "01911111111" }).map((r) => ({ ...r, deletedAt: "x" })),
    ...bulk("e", 30, { FAILED_DELIVERY: 30 }, { phone: "01911111111" }).map((r) => ({ ...r, offloadedAt: "x" })),
  ];
  const stranger = bulk("f", 60, { COMPLETED: 60 }, { phone: "01733333333" });
  const store = makeStore([...onPhone, ...acctOnly, ...guest, ...hidden, ...stranger]);

  const s = await C.getCustomerOrderSummary(store, "a0");
  assert.equal(s.totals.orders, 5900, "5200 + 400 + 300, exact (NOT capped at 5000/5001)");
  assert.equal(s.totals.delivered, 3350, "3000 + 250 + 100");
  assert.equal(s.totals.failedDelivery, 1450, "1200 + 100 + 150");
  assert.equal(s.totals.cancelled, 300);
  assert.equal(s.totals.returned, 50);
  assert.equal(s.totals.inProgress, 750, "700 pending + 50 shipped");
  assert.equal(s.truncated, true);
  assert.equal(s.historyLimit, C.HISTORY_MATCH_CAP);

  // the totals come from ONE aggregate over the identity: no order list was resolved, no id list was passed
  assert.equal(store.calls.findMatches.length, 0, "the count must not load matching orders");
  assert.equal(store.calls.countByStatus.length, 1);
  assert.deepEqual(Object.keys(store.calls.countByStatus[0]).sort(), ["anchorId", "customerId", "phoneKey"]);
  assert.equal(store.calls.countByStatus[0].customerId, "u9");
  assert.equal(store.calls.countByStatus[0].phoneKey, "8801911111111");
});

test("REGRESSION >5,000: the history table stays capped, but its summary is the same exact aggregate", async () => {
  const many = bulk("a", 5400, { COMPLETED: 3100, FAILED_DELIVERY: 1300, PENDING: 1000 }, { customerId: "u9", phone: "01911111111" });
  const store = makeStore(many);
  const h = await C.getCustomerOrderHistory(store, "a0", { limit: 100, page: 1 });
  assert.equal(h.summary.totals.orders, 5400);
  assert.equal(h.summary.totals.delivered, 3100);
  assert.equal(h.summary.totals.failedDelivery, 1300);
  assert.equal(h.summary.truncated, true);
  assert.ok(h.meta.total === C.HISTORY_MATCH_CAP || h.meta.total === C.HISTORY_MATCH_CAP + 1, "the browsable list is capped at 5,000 (+ the anchor itself when the cap cut it off)");
  assert.ok(h.meta.total < h.summary.totals.orders, "list total is capped while the summary is exact");
  assert.equal(store.calls.findMatches[0].limit, C.HISTORY_MATCH_CAP + 1);
  // filters still work and still page inside the capped list; the summary never changes with them
  const failed = await C.getCustomerOrderHistory(store, "a0", { status: "FAILED_DELIVERY", limit: 10 });
  assert.equal(failed.summary.totals.failedDelivery, 1300);
  assert.ok(failed.meta.total <= C.HISTORY_MATCH_CAP + 1);
  assert.ok(failed.data.every((r) => r.status === "FAILED_DELIVERY"));
});

test("REGRESSION guest >5,000: exact by canonical phone (every spelling), another customer's orders excluded", async () => {
  const spellings = ["01911111111", "+8801911111111", "019-1111 1111", "008801911111111"];
  const rows = [];
  for (let k = 0; k < 4; k++) rows.push(...bulk(`g${k}_`, 1400, { COMPLETED: 900, FAILED_DELIVERY: 400, PENDING: 100 }, { phone: spellings[k] }));
  const store = makeStore([...rows, ...bulk("z", 500, { COMPLETED: 500 }, { phone: "01744444444" })]);
  const s = await C.getCustomerOrderSummary(store, "g0_0");
  assert.deepEqual([s.totals.orders, s.totals.delivered, s.totals.failedDelivery], [5600, 3600, 1600]);
  assert.equal(s.identity.basis, "PHONE");
  assert.equal(s.truncated, true);
});

test("the cap boundary: exactly 5,000 orders is NOT truncated, 5,001 is - both with exact totals", async () => {
  const at = makeStore(bulk("a", 5000, { COMPLETED: 4000, FAILED_DELIVERY: 1000 }, { phone: "01911111111" }));
  const s5000 = await C.getCustomerOrderSummary(at, "a0");
  assert.deepEqual([s5000.totals.orders, s5000.totals.delivered, s5000.totals.failedDelivery, s5000.truncated], [5000, 4000, 1000, false]);
  const over = makeStore(bulk("a", 5001, { COMPLETED: 4001, FAILED_DELIVERY: 1000 }, { phone: "01911111111" }));
  const s5001 = await C.getCustomerOrderSummary(over, "a0");
  assert.deepEqual([s5001.totals.orders, s5001.totals.delivered, s5001.totals.failedDelivery, s5001.truncated], [5001, 4001, 1000, true]);
});

test("the anchor stays in its own history when it is older than the capped window (list), and totals still include everything", async () => {
  const many = bulk("m", C.HISTORY_MATCH_CAP + 3, { COMPLETED: C.HISTORY_MATCH_CAP + 3 }, { customerId: "u9", phone: "01911111111" });
  const anchor = { id: "m-anchor", orderNumber: "ORD-ANCHOR", customerId: "u9", customerName: "Big", customerPhone: "01911111111", status: "FAILED_DELIVERY", paymentStatus: "UNPAID", total: 1, createdAt: "2020-01-01T00:00:00.000Z" };
  const h = await C.getCustomerOrderHistory(makeStore([...many, anchor]), "m-anchor", { limit: 100, search: "ANCHOR" });
  assert.deepEqual(h.data.map((r) => r.id), ["m-anchor"]);
  assert.equal(h.summary.totals.orders, C.HISTORY_MATCH_CAP + 4);
  assert.equal(h.summary.totals.failedDelivery, 1);
});

test("no usable identity: the aggregate counts ONLY the anchor order (never strangers with the same unusable phone)", async () => {
  const store = makeStore();
  const s = await C.getCustomerOrderSummary(store, "s1");
  assert.equal(s.totals.orders, 1);
  assert.deepEqual(store.calls.countByStatus[0], { anchorId: "s1", customerId: null, phoneKey: null });
  assert.equal(s.truncated, false);
});

// ------------------------------------------------------------------------------------------------ Delivered / Failed Delivery
test("summary counts Delivered (COMPLETED) and Failed Delivery separately from the other outcomes", async () => {
  const s = await C.getCustomerOrderSummary(makeStore(), "o1");
  assert.deepEqual(s.totals, { orders: 5, delivered: 2, failedDelivery: 1, cancelled: 1, returned: 0, refunded: 0, inProgress: 1 });
  assert.equal(s.customer.name, "Rahim Uddin");
  assert.equal(s.customer.registered, true);
  const other = await C.getCustomerOrderSummary(makeStore(), "b1");
  assert.deepEqual(other.totals, { orders: 2, delivered: 1, failedDelivery: 1, cancelled: 0, returned: 0, refunded: 0, inProgress: 0 });
  assert.equal(C.summarizeStatuses({ PENDING: 1, CONFIRMED: 1, PROCESSING: 1, READY_TO_SHIP: 1, SHIPPED: 1 }).inProgress, 5);
});

test("each row carries what the table shows: id, number, date, amount, payment status, order status, failed-delivery detail, phone", async () => {
  const res = await C.getCustomerOrderHistory(makeStore(), "o1", { limit: 100 });
  const o3 = res.data.find((r) => r.id === "o3");
  for (const k of ["id", "orderNumber", "createdAt", "total", "paymentStatus", "status", "customerPhone"]) assert.ok(k in o3, k);
  assert.equal(o3.status, "FAILED_DELIVERY");
  assert.equal(o3.failedDeliveryStatus, "PENDING");
  assert.equal(res.data.find((r) => r.id === "o1").isCurrentOrder, true);
  assert.equal(res.data.find((r) => r.id === "o4").samePhoneAsCurrent, false, "o4 was placed with a different phone than o1");
  assert.equal(res.data.find((r) => r.id === "o2").samePhoneAsCurrent, true, "+8801712345678 is the same phone as 01712345678");
});

// ------------------------------------------------------------------------------------------------ filters + pagination
test("filters: status, payment status, order number, dates and match-basis narrow the list; the summary stays customer-wide", async () => {
  const store = makeStore();
  const delivered = await C.getCustomerOrderHistory(store, "o1", { status: "COMPLETED" });
  assert.deepEqual(ids(delivered), ["o1", "o2"]);
  assert.equal(delivered.summary.totals.orders, 5, "summary ignores the list filters");
  const failed = await C.getCustomerOrderHistory(store, "o1", { status: "FAILED_DELIVERY" });
  assert.deepEqual(ids(failed), ["o3"]);
  const unpaid = await C.getCustomerOrderHistory(store, "o1", { paymentStatus: "UNPAID" });
  assert.deepEqual(ids(unpaid), ["o3", "o4", "o7"]);
  const num = await C.getCustomerOrderHistory(store, "o1", { search: "ord-7" });
  assert.deepEqual(ids(num), ["o7"]);
  const acct = await C.getCustomerOrderHistory(store, "o1", { match: "account", limit: 100 });
  assert.deepEqual(ids(acct), ["o1", "o2", "o4"]);
  const phone = await C.getCustomerOrderHistory(store, "o1", { match: "phone", limit: 100 });
  assert.deepEqual(ids(phone), ["o1", "o2", "o3", "o7"]);
  const since = await C.getCustomerOrderHistory(store, "o1", { dateFrom: "2026-03-01", limit: 100 });
  assert.deepEqual(ids(since), ["o3", "o4", "o7"]);
});

test("a filter can only SHRINK the result: 'matched by account' on a guest order is empty, never the whole history", async () => {
  const store = makeStore();
  const res = await C.getCustomerOrderHistory(store, "o3", { match: "account" });
  assert.equal(res.meta.total, 0);
  assert.deepEqual(res.data, []);
  assert.equal(res.summary.totals.orders, 4);
  const none = await C.getCustomerOrderHistory(store, "s1", { match: "phone" });
  assert.equal(none.meta.total, 0);
});

test("invalid filter values are rejected (400), never ignored into a wider list", async () => {
  for (const q of [{ status: "SHIPPED;DROP" }, { status: "completed" }, { paymentStatus: "NOPE" }, { match: "name" }, { match: "all" }]) {
    await assert.rejects(() => C.getCustomerOrderHistory(makeStore(), "o1", q), (e) => e instanceof C.CustomerHistoryError && e.code === "BAD_REQUEST", JSON.stringify(q));
  }
});

test("pagination: page/limit are bounded, totals and totalPages are right, pages do not overlap, a page past the end is empty", async () => {
  const store = makeStore();
  const p1 = await C.getCustomerOrderHistory(store, "o1", { page: 1, limit: 2, sortBy: "orderNumber", sortOrder: "asc" });
  const p2 = await C.getCustomerOrderHistory(store, "o1", { page: 2, limit: 2, sortBy: "orderNumber", sortOrder: "asc" });
  const p3 = await C.getCustomerOrderHistory(store, "o1", { page: 3, limit: 2, sortBy: "orderNumber", sortOrder: "asc" });
  assert.deepEqual(p1.meta, { total: 5, page: 1, limit: 2, totalPages: 3 });
  assert.deepEqual([p1, p2, p3].map((p) => p.data.map((r) => r.id)), [["o1", "o2"], ["o3", "o4"], ["o7"]]);
  const past = await C.getCustomerOrderHistory(store, "o1", { page: 99, limit: 2 });
  assert.deepEqual(past.data, []);
  assert.equal(past.meta.total, 5);
  // bounds: junk -> defaults, huge limit -> 100 max
  const junk = await C.getCustomerOrderHistory(store, "o1", { page: "abc", limit: "-5" });
  assert.equal(junk.meta.page, 1);
  assert.equal(junk.meta.limit, C.HISTORY_DEFAULT_PAGE_SIZE);
  const huge = await C.getCustomerOrderHistory(store, "o1", { limit: 100000 });
  assert.equal(huge.meta.limit, C.HISTORY_MAX_PAGE_SIZE);
});

test("default order is newest first", async () => {
  const res = await C.getCustomerOrderHistory(makeStore(), "o1", { limit: 100 });
  const dates = res.data.map((r) => r.createdAt);
  assert.deepEqual(dates, [...dates].sort().reverse());
});

// ------------------------------------------------------------------------------------------------ RBAC + wiring (real source files)
test("RBAC: both routes need the admin-side account tier AND orders.view - no new permission key, no public access", () => {
  const src = read("src/modules/orders/customer-history/customer-order-history.controller.ts");
  const routes = [...src.matchAll(/@Roles\(([^)]*)\)\s*@RequirePermissions\(([^)]*)\)\s*@Get\('([^']+)'\)/g)];
  assert.deepEqual(routes.map((m) => m[3]).sort(), [":id/customer-orders", ":id/customer-summary"]);
  for (const m of routes) {
    assert.match(m[1], /Role\.SUPER_ADMIN, Role\.ADMIN, Role\.STAFF/);
    assert.equal(m[2].trim(), "'orders.view'");
  }
  assert.equal((src.match(/@Get\(/g) ?? []).length, 2, "no unguarded extra route");
  assert.ok(!/@Public\(/.test(src), "never public");
  assert.ok(!/@Post|@Patch|@Delete|@Put/.test(src), "read-only");
});

test("RBAC: the permission catalog needs no new key (orders.view exists) and the module registers the controller + service", () => {
  assert.match(read("src/modules/rbac/permission-catalog.ts"), /key: 'orders\.view'/);
  const mod = read("src/modules/orders/orders.module.ts");
  assert.match(mod, /OrderCustomerHistoryController,/);
  assert.match(mod, /OrderCustomerHistoryService,/);
});

test("visibility: the service reuses the All Orders list rules and the raw SQL repeats the live-only conditions", () => {
  const src = read("src/modules/orders/customer-history/customer-order-history.service.ts");
  assert.match(src, /orders\.buildListWhere\(\)/, "anchor + counts use the shared visibility builder");
  assert.match(src, /orders\.buildListWhere\(\{/, "page filters use the shared builder (validates dates too)");
  assert.match(src, /o\."deletedAt" IS NULL/);
  assert.match(src, /o\."offloadedAt" IS NULL/);
  assert.match(src, /order_phone_key\(o\."customerPhone"\)/);
  assert.ok(!/customerName/.test(src.split("findPage")[0].split("findMatches")[1] ?? ""), "name is not part of the matching query");
  // the SQL is parameterised (Prisma.sql), never string-built from user input
  assert.match(src, /Prisma\.sql`/);
  assert.ok(!/\$queryRawUnsafe|\$executeRawUnsafe/.test(src));
});

test("migration: adds only the function + index, sorts last, is checksum-locked", () => {
  const dir = "prisma/migrations/20270120010000_order_customer_phone_key";
  assert.ok(existsSync(path.join(root, dir, "migration.sql")));
  const sql = read(`${dir}/migration.sql`).replace(/--.*$/gm, "");
  assert.match(sql, /CREATE OR REPLACE FUNCTION order_phone_key/);
  assert.match(sql, /IMMUTABLE/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS "orders_customerPhoneKey_idx" ON "orders" \(order_phone_key\("customerPhone"\)\)/);
  assert.ok(!/DROP|ALTER TABLE|UPDATE |DELETE |TRUNCATE/i.test(sql), "additive only");
  const lock = JSON.parse(read("prisma/migration-checksums.json"));
  assert.ok(lock.migrations["20270120010000_order_customer_phone_key"]?.sha256, "locked in migration-checksums.json");
});

test("AUDIT FIX wiring: the service counts with ONE database aggregate - live-only, indexed predicates, no id list, no cap", () => {
  const src = read("src/modules/orders/customer-history/customer-order-history.service.ts");
  const body = src.slice(src.indexOf("async countByStatus"));
  assert.match(body, /GROUP BY o\."status"/);
  assert.match(body, /COUNT\(\*\)/);
  assert.match(body, /o\."deletedAt" IS NULL/);
  assert.match(body, /o\."offloadedAt" IS NULL/);
  assert.match(body, /o\."customerId" = \$\{customerId\}::text OR order_phone_key\(o\."customerPhone"\) = \$\{phoneKey\}::text/);
  assert.match(body, /o\."id" = \$\{anchorId\}::text/, "no usable identity => the anchor alone");
  assert.ok(!/\bin:\s*ids|LIMIT|HISTORY_MATCH_CAP|\.slice\(/.test(body), "the aggregate has no id list and no cap");
  const core = read("src/modules/orders/customer-history/customer-order-history.core.ts");
  assert.ok(!/countByStatus\([^)]*\.map\(/.test(core), "totals are never computed from a list of ids");
});
