// MINI PHASE 00C - Customer Order Count & History: counting rule, matching, pagination, paid/due, RBAC wiring (plain node:test; no DB).
//   npm run test:customer-orders
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
const C = await import("./customer-orders.core.ts");
const root = process.cwd();
const read = (p) => readFileSync(path.join(root, p), "utf8");

// ---- an in-memory store that applies the SAME rules as the Prisma store (visible orders, customerId relationship only) ----
function makeStore({ users, orders }) {
  const visible = (o) => !o.deletedAt && !o.offloadedAt;
  const counters = { page: 0, profiles: 0, counts: 0, spending: 0, orderPages: 0 };
  const live = (ids) => orders.filter((o) => visible(o) && o.customerId && ids.includes(o.customerId));
  const n = (id) => orders.filter((o) => visible(o) && o.customerId === id).length;
  return {
    counters,
    async findCustomerPage({ search, sortBy, sortOrder, hasOrders, skip, take }) {
      counters.page++;
      let rows = users.filter((u) => u.role === "CUSTOMER");
      if (search) rows = rows.filter((u) => [u.name, u.email, u.phone ?? ""].some((v) => v.toLowerCase().includes(search.toLowerCase())));
      if (hasOrders !== undefined) rows = rows.filter((u) => (n(u.id) > 0) === hasOrders);
      const dir = sortOrder === "asc" ? 1 : -1;
      rows.sort((a, b) => {
        const k = sortBy === "orderCount" ? n(a.id) - n(b.id) : sortBy === "name" ? a.name.localeCompare(b.name) : a.createdAt - b.createdAt;
        return k * dir || a.id.localeCompare(b.id);
      });
      return { ids: rows.slice(skip, skip + take).map((u) => u.id), total: rows.length };
    },
    async loadProfiles(ids) { counters.profiles++; return users.filter((u) => ids.includes(u.id)).map(({ role, ...u }) => u); },
    async countByCustomerStatus(ids) {
      counters.counts++;
      const m = new Map();
      for (const o of live(ids)) m.set(`${o.customerId}|${o.status}`, (m.get(`${o.customerId}|${o.status}`) ?? 0) + 1);
      return [...m].map(([k, v]) => ({ customerId: k.split("|")[0], status: k.split("|")[1], n: v }));
    },
    async paidSpendingByCustomer(ids) {
      counters.spending++;
      const m = new Map();
      for (const o of live(ids).filter((x) => x.paymentStatus === "PAID")) m.set(o.customerId, (m.get(o.customerId) ?? 0) + o.total);
      return [...m].map(([customerId, amount]) => ({ customerId, amount }));
    },
    async findCustomer(id) { const u = users.find((x) => x.id === id && x.role === "CUSTOMER"); if (!u) return null; const { role, ...p } = u; return p; },
    async findOrdersPage({ customerId, status, paymentStatus, skip, take }) {
      counters.orderPages++;
      const rows = orders
        .filter((o) => visible(o) && o.customerId === customerId && (!status || o.status === status) && (!paymentStatus || o.paymentStatus === paymentStatus))
        .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
      return { rows: rows.slice(skip, skip + take), total: rows.length };
    },
  };
}
const user = (id, name, extra = {}) => ({ id, name, email: `${id}@t.local`, phone: null, isActive: true, createdAt: new Date(2026, 0, Number(id.replace(/\D/g, "")) || 1), role: "CUSTOMER", ...extra });
let seq = 0;
const order = (customerId, status = "PENDING", extra = {}) => {
  seq++;
  return { id: `o${String(seq).padStart(4, "0")}`, orderNumber: `BK-${seq}`, customerId, status, paymentStatus: "UNPAID", total: 100, createdAt: new Date(2026, 5, 1, 0, seq), payments: [], deletedAt: null, offloadedAt: null, ...extra };
};
const byName = (res, id) => res.data.find((c) => c.id === id);

// ------------------------------------------------------------------------------------------------ counts
test("zero orders: count is 0, not missing", async () => {
  const s = makeStore({ users: [user("u1", "Zero")], orders: [] });
  const r = await C.listCustomers(s);
  assert.equal(byName(r, "u1").totalOrders, 0);
  assert.equal(byName(r, "u1").orderCount, 0);
  assert.equal(byName(r, "u1").completedOrders, 0);
  assert.equal(byName(r, "u1").totalSpending, 0);
});

test("one order and several orders are counted exactly once each", async () => {
  const s = makeStore({ users: [user("u1", "One"), user("u2", "Many")], orders: [order("u1"), order("u2"), order("u2"), order("u2", "COMPLETED")] });
  const r = await C.listCustomers(s);
  assert.equal(byName(r, "u1").totalOrders, 1);
  assert.equal(byName(r, "u2").totalOrders, 3);
});

test("completed and pending: total keeps both, completed counts only COMPLETED", async () => {
  const s = makeStore({ users: [user("u1", "A")], orders: [order("u1", "COMPLETED"), order("u1", "COMPLETED"), order("u1", "PENDING"), order("u1", "SHIPPED")] });
  const c = await C.getCustomer(s, "u1");
  assert.equal(c.totalOrders, 4);
  assert.equal(c.completedOrders, 2);
  assert.equal(c.inProgressOrders, 2);
});

test("cancelled / returned / refunded / failed-delivery stay in the historical total (not silently excluded)", async () => {
  const s = makeStore({ users: [user("u1", "A")], orders: [order("u1", "CANCELLED"), order("u1", "RETURNED"), order("u1", "REFUNDED"), order("u1", "FAILED_DELIVERY"), order("u1", "COMPLETED")] });
  const c = await C.getCustomer(s, "u1");
  assert.equal(c.totalOrders, 5);
  assert.equal(c.completedOrders, 1);
  assert.deepEqual([c.cancelledOrders, c.returnedOrders, c.refundedOrders, c.failedDeliveryOrders], [1, 1, 1, 1]);
});

test("soft-deleted and offloaded orders are not counted and not listed", async () => {
  const s = makeStore({ users: [user("u1", "A")], orders: [order("u1"), order("u1", "PENDING", { deletedAt: new Date() }), order("u1", "PENDING", { offloadedAt: new Date() })] });
  assert.equal((await C.getCustomer(s, "u1")).totalOrders, 1);
  assert.equal((await C.getCustomerOrders(s, "u1")).meta.total, 1);
});

test("matching uses the customer relationship only: same name / phone / e-mail never merges customers; guest orders are no one's", async () => {
  const users = [user("u1", "Rahim", { phone: "01712345678" }), user("u2", "Rahim", { phone: "01712345678" })];
  const orders = [order("u1"), order("u2"), order("u2"), order(null), order(null)];
  orders[3].customerPhone = "01712345678"; orders[3].customerName = "Rahim";
  const s = makeStore({ users, orders });
  const r = await C.listCustomers(s);
  assert.equal(byName(r, "u1").totalOrders, 1);
  assert.equal(byName(r, "u2").totalOrders, 2);
  assert.deepEqual((await C.getCustomerOrders(s, "u1")).data.map((o) => o.id), [orders[0].id]);
});

test("the two aggregates are constant per page (no N+1)", async () => {
  const users = Array.from({ length: 25 }, (_, i) => user(`u${i + 1}`, `C${i + 1}`));
  const s = makeStore({ users, orders: users.flatMap((u) => [order(u.id), order(u.id, "COMPLETED")]) });
  const r = await C.listCustomers(s, { limit: 20 });
  assert.equal(r.data.length, 20);
  assert.deepEqual(s.counters, { page: 1, profiles: 1, counts: 1, spending: 1, orderPages: 0 });
});

test("total spending counts only PAID visible orders", async () => {
  const s = makeStore({ users: [user("u1", "A")], orders: [order("u1", "COMPLETED", { paymentStatus: "PAID", total: 250 }), order("u1", "PENDING", { total: 999 }), order("u1", "COMPLETED", { paymentStatus: "PAID", total: 50, deletedAt: new Date() })] });
  assert.equal((await C.getCustomer(s, "u1")).totalSpending, 250);
});

// ------------------------------------------------------------------------------------------------ pagination / search / sort / filter
test("order count is the same on every page and across pages; pagination meta is right", async () => {
  const users = Array.from({ length: 45 }, (_, i) => user(`u${i + 1}`, `C${String(i + 1).padStart(2, "0")}`));
  const orders = users.flatMap((u, i) => Array.from({ length: i % 4 }, () => order(u.id)));
  const s = makeStore({ users, orders });
  const seen = new Map();
  for (const page of [1, 2, 3]) {
    const r = await C.listCustomers(s, { page, limit: 20 });
    assert.equal(r.meta.total, 45);
    assert.equal(r.meta.totalPages, 3);
    for (const c of r.data) { assert.ok(!seen.has(c.id), "no customer on two pages"); seen.set(c.id, c.totalOrders); }
  }
  assert.equal(seen.size, 45);
  const expect = new Map(users.map((u) => [u.id, orders.filter((o) => o.customerId === u.id).length]));
  for (const [id, n] of seen) assert.equal(n, expect.get(id), id);
  assert.equal((await C.listCustomers(s, { page: 3, limit: 20 })).data.length, 5);
});

test("search keeps working and the count stays correct", async () => {
  const s = makeStore({ users: [user("u1", "Alice"), user("u2", "Bob")], orders: [order("u2"), order("u2")] });
  const r = await C.listCustomers(s, { search: "bob" });
  assert.equal(r.meta.total, 1);
  assert.equal(r.data[0].totalOrders, 2);
});

test("sort by order count (both directions) and hasOrders filter", async () => {
  const s = makeStore({ users: [user("u1", "A"), user("u2", "B"), user("u3", "C")], orders: [order("u2"), order("u2"), order("u3")] });
  assert.deepEqual((await C.listCustomers(s, { sortBy: "orderCount", sortOrder: "desc" })).data.map((c) => c.id), ["u2", "u3", "u1"]);
  assert.deepEqual((await C.listCustomers(s, { sortBy: "orderCount", sortOrder: "asc" })).data.map((c) => c.id), ["u1", "u3", "u2"]);
  assert.deepEqual((await C.listCustomers(s, { hasOrders: "true" })).data.map((c) => c.id).sort(), ["u2", "u3"]);
  assert.deepEqual((await C.listCustomers(s, { hasOrders: "false" })).data.map((c) => c.id), ["u1"]);
});

test("bad query values are rejected, not guessed", async () => {
  const s = makeStore({ users: [], orders: [] });
  await assert.rejects(C.listCustomers(s, { sortBy: "password" }), (e) => e.code === "BAD_REQUEST");
  await assert.rejects(C.listCustomers(s, { hasOrders: "maybe" }), (e) => e.code === "BAD_REQUEST");
  await assert.rejects(C.getCustomerOrders(s, "u1", { status: "NOPE" }), (e) => e.code === "BAD_REQUEST");
  await assert.rejects(C.getCustomerOrders(s, "u1", { paymentStatus: "NOPE" }), (e) => e.code === "BAD_REQUEST");
  assert.equal((await C.listCustomers(s, { page: "abc", limit: "-3" })).meta.page, 1);
  assert.equal((await C.listCustomers(s, { limit: 100000 })).meta.limit, 100);
});

test("escapeLike makes % and _ literal", () => {
  assert.equal(C.escapeLike("50%_off\\"), "50\\%\\_off\\\\");
});

// ------------------------------------------------------------------------------------------------ history
test("history: paginates, newest first, filters, and the page total equals the header count", async () => {
  const orders = Array.from({ length: 23 }, () => order("u1", "PENDING"));
  orders.push(order("u1", "COMPLETED"), order("u2", "PENDING"));
  const s = makeStore({ users: [user("u1", "A"), user("u2", "B")], orders });
  const p1 = await C.getCustomerOrders(s, "u1", { page: 1, limit: 10 });
  const p3 = await C.getCustomerOrders(s, "u1", { page: 3, limit: 10 });
  assert.equal(p1.data.length, 10);
  assert.equal(p3.data.length, 4);
  assert.equal(p1.meta.total, (await C.getCustomer(s, "u1")).totalOrders);
  assert.equal(p1.meta.totalPages, 3);
  assert.ok(new Date(p1.data[0].createdAt) >= new Date(p1.data[1].createdAt));
  const all = [];
  for (const page of [1, 2, 3]) all.push(...(await C.getCustomerOrders(s, "u1", { page, limit: 10 })).data.map((o) => o.id));
  assert.equal(new Set(all).size, 24, "no order repeated or lost across pages");
  assert.equal((await C.getCustomerOrders(s, "u1", { status: "COMPLETED" })).meta.total, 1);
});

test("history row: id (for navigation), number, date, status, payment, total, paid, due, courier", () => {
  const row = C.toHistoryRow({ id: "abc", orderNumber: "BK-9", createdAt: new Date(0), status: "SHIPPED", paymentStatus: "PARTIALLY_PAID", total: "1000.00",
    payments: [{ amount: "400.00", status: "PARTIALLY_PAID" }], courierName: "Pathao", courierConsignmentId: "C1", trackingNumber: "T1", trackingUrl: null, courierStatus: "In transit" });
  assert.equal(row.id, "abc");
  assert.equal(row.total, 1000);
  assert.equal(row.paidAmount, 400);
  assert.equal(row.dueAmount, 600);
  assert.deepEqual(row.courier, { name: "Pathao", consignmentId: "C1", trackingNumber: "T1", trackingUrl: null, status: "In transit" });
});

test("paid / due: fully paid, refunded, unpaid, no courier", () => {
  const paid = C.toHistoryRow({ id: "a", orderNumber: "1", createdAt: new Date(), status: "COMPLETED", paymentStatus: "PAID", total: 500, payments: [{ amount: 500, status: "PAID" }] });
  assert.deepEqual([paid.paidAmount, paid.dueAmount, paid.courier], [500, 0, null]);
  const refunded = C.toHistoryRow({ id: "b", orderNumber: "2", createdAt: new Date(), status: "REFUNDED", paymentStatus: "REFUNDED", total: 500, payments: [{ amount: 500, status: "PAID" }, { amount: 500, status: "REFUNDED" }] });
  assert.equal(refunded.paidAmount, 0);
  const unpaid = C.toHistoryRow({ id: "c", orderNumber: "3", createdAt: new Date(), status: "PENDING", paymentStatus: "UNPAID", total: 500, payments: [{ amount: 500, status: "UNPAID" }] });
  assert.deepEqual([unpaid.paidAmount, unpaid.dueAmount], [0, 500]);
});

test("history: empty state and unknown / non-customer ids", async () => {
  const s = makeStore({ users: [user("u1", "A"), { ...user("s1", "Staff"), role: "STAFF" }], orders: [order("s1")] });
  const r = await C.getCustomerOrders(s, "u1");
  assert.deepEqual([r.data.length, r.meta.total, r.meta.totalPages], [0, 0, 0]);
  await assert.rejects(C.getCustomerOrders(s, "nope"), (e) => e.code === "NOT_FOUND");
  await assert.rejects(C.getCustomerOrders(s, "s1"), (e) => e.code === "NOT_FOUND");
  await assert.rejects(C.getCustomer(s, "s1"), (e) => e.code === "NOT_FOUND");
});

test("one customer's history never contains another customer's order", async () => {
  const a = Array.from({ length: 5 }, () => order("u1")); const b = Array.from({ length: 5 }, () => order("u2"));
  const s = makeStore({ users: [user("u1", "A"), user("u2", "B")], orders: [...a, ...b] });
  const ids = (await C.getCustomerOrders(s, "u1", { limit: 100 })).data.map((o) => o.id);
  assert.deepEqual(ids.sort(), a.map((o) => o.id).sort());
});

// ------------------------------------------------------------------------------------------------ wiring (source-level guards: Prisma / Nest are not installed in this sandbox)
test("wiring: every order query of the service applies the visible-orders rule and customerId only", () => {
  const src = read("src/modules/customers/customers.service.ts");
  assert.match(src, /const VISIBLE[^=]*=\s*\{\s*deletedAt:\s*null,\s*offloadedAt:\s*null\s*\}/);
  assert.equal((src.match(/\.\.\.VISIBLE/g) ?? []).length, 3, "groupBy x2 + history page use VISIBLE");
  assert.match(src, /o\."deletedAt" IS NULL AND o\."offloadedAt" IS NULL/);
  assert.doesNotMatch(src, /customerPhone|customerName|customerEmail/, "no text-based matching");
  assert.doesNotMatch(src, /customerOrders:\s*\{/, "never loads every order of a customer");
});

test("wiring: RBAC - customers.view on list/profile; customers.view AND orders.view on the history; no weaker route", () => {
  const src = read("src/modules/customers/customers.controller.ts");
  assert.match(src, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN, Role\.STAFF\)/);
  assert.match(src, /@Get\(\)\s*@RequirePermissions\('customers\.view'\)/);
  assert.match(src, /@Get\(':id'\)\s*@RequirePermissions\('customers\.view'\)/);
  assert.match(src, /@Get\(':id\/orders'\)\s*@RequireAllPermissions\('customers\.view', 'orders\.view'\)/);
  assert.equal((src.match(/@Get\(/g) ?? []).length, 3);
  const cat = read("src/modules/rbac/permission-catalog.ts");
  assert.match(cat, /key: 'customers\.view'/);
  assert.match(cat, /key: 'orders\.view'/);
});

test("wiring: the migration set is untouched (no new migration for this task)", () => {
  assert.doesNotMatch(read("src/modules/customers/customers.service.ts"), /migrat/i);
});

// ------------------------------------------------------------------------------------------------ MINI PHASE 00F: image / phone / e-mail on the admin list + details
const PIC = "https://lh3.googleusercontent.com/a/ACg8oc-photo=s96-c";
test("00F: list rows carry image, name, phone and e-mail; a missing image / phone stays null (never invented), counts unchanged", async () => {
  const users = [
    user("u1", "Rahim Uddin", { phone: "01712345678", image: PIC }),
    user("u2", "No Extras", { phone: null, image: null }),
    user("u3", "Never Set"), // legacy row: the image / phone keys are absent altogether
  ];
  const s = makeStore({ users, orders: [order("u1"), order("u1", "COMPLETED"), order("u2")] });
  const r = await C.listCustomers(s);
  const a = byName(r, "u1");
  assert.deepEqual([a.name, a.phone, a.email, a.image], ["Rahim Uddin", "01712345678", "u1@t.local", PIC]);
  assert.equal(a.totalOrders, 2);
  assert.equal(a.completedOrders, 1);
  const b = byName(r, "u2");
  assert.deepEqual([b.phone, b.image, b.totalOrders], [null, null, 1]);
  const c = byName(r, "u3");
  assert.equal(c.image ?? null, null);
  assert.equal(c.totalOrders, 0);
  assert.equal("passwordHash" in a, false, "the profile never leaks credentials");
  assert.deepEqual(s.counters, { page: 1, profiles: 1, counts: 1, spending: 1, orderPages: 0 }, "still one profile load + two aggregates per page");
});

test("00F: the detail response shows the same image / phone / e-mail / name as the list row (one source: users.*)", async () => {
  const users = [user("u1", "Rahim Uddin", { phone: "01712345678", image: PIC }), user("u2", "Plain")];
  const s = makeStore({ users, orders: [order("u1")] });
  const list = await C.listCustomers(s);
  for (const id of ["u1", "u2"]) {
    const row = byName(list, id);
    const d = await C.getCustomer(s, id);
    for (const k of ["name", "phone", "email", "image"]) assert.equal(d[k] ?? null, row[k] ?? null, `${id}.${k}`);
    assert.equal(d.totalOrders, row.totalOrders);
  }
  await assert.rejects(() => C.getCustomer(s, "missing"), /Customer not found/);
});

test("00F: search (name / e-mail / phone), pagination and the order-count sort behave as before with the new fields present", async () => {
  const users = Array.from({ length: 25 }, (_, i) => user(`u${i + 1}`, `Cust ${i + 1}`, { phone: i === 4 ? "01799999999" : null, image: i % 2 ? PIC : null }));
  const s = makeStore({ users, orders: [order("u7"), order("u7"), order("u3")] });
  assert.equal((await C.listCustomers(s, { search: "01799999999" })).data.map((c) => c.id).join(), "u5");
  const p1 = await C.listCustomers(s, { limit: 10, page: 1 });
  const p3 = await C.listCustomers(s, { limit: 10, page: 3 });
  assert.deepEqual([p1.data.length, p3.data.length, p1.meta.total, p1.meta.totalPages], [10, 5, 25, 3]);
  const top = await C.listCustomers(s, { sortBy: "orderCount", sortOrder: "desc", limit: 2 });
  assert.deepEqual(top.data.map((c) => [c.id, c.totalOrders]), [["u7", 2], ["u3", 1]]);
});

test("00F wiring: the profile select adds only image (existing column), exposes no credentials, search still covers phone, no new migration", () => {
  const src = read("src/modules/customers/customers.service.ts");
  const sel = src.slice(src.indexOf("const profileSelect"), src.indexOf("satisfies Prisma.UserSelect"));
  for (const f of ["id", "name", "email", "phone", "image", "address", "isActive", "createdAt"]) assert.match(sel, new RegExp(`\\b${f}: true`), f);
  assert.doesNotMatch(sel, /passwordHash|role:|refreshTokens/);
  assert.match(src, /\{ phone: \{ contains: search, mode: 'insensitive' \} \}/);
  const newest = readdirSync(path.join(root, "prisma/migrations")).filter((d) => /^\d{14}_/.test(d)).sort().pop();
  assert.equal(newest, "20270125010000_user_profile_image", "00F adds no migration");
});
