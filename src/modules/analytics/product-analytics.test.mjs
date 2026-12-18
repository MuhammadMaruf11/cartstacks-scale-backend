// Run with: npm run test:product-analytics
// (node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/analytics/product-analytics.test.mjs)
// MINI PHASE 14A: pure rules + source-level wiring of RBAC, privacy and the additive migration. No database, no Nest.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  buildDedupeKey, EVENT_DEDUPE_WINDOW_MS, isAutomatedUserAgent, resolveRange, parseProductIds, foldMetrics,
  ORDERED_STATUSES, NOT_ORDERED_STATUSES, MAX_SUMMARY_PRODUCTS,
} from "./product-analytics.policy.ts";
import { PERMISSION_CATALOG, DEFAULT_ROLE_PERMISSIONS } from "../rbac/permission-catalog.ts";

const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const controller = read("src/modules/analytics/product-analytics.controller.ts");
const service = read("src/modules/analytics/product-analytics.service.ts");
const publicCtl = read("src/modules/analytics/analytics.controller.ts");
const dto = read("src/modules/analytics/dto/track-product-event.dto.ts");
const schema = read("prisma/schema.prisma");
const migDir = readdirSync(new URL("../../../prisma/migrations", import.meta.url)).filter((n) => n.endsWith("_product_analytics"));
const migration = read(`prisma/migrations/${migDir[0]}/migration.sql`);
const T0 = new Date("2026-12-01T10:00:00.000Z");

test("dedupe key: stable inside a window, different across windows / types / variations / sessions / products", () => {
  const b = { type: "VIEW", sessionId: "s1", productId: "p1", now: T0 };
  const k = buildDedupeKey(b);
  assert.match(k, /^[0-9a-f]{64}$/);
  assert.equal(buildDedupeKey({ ...b, now: new Date(T0.getTime() + 60_000) }), k);
  assert.notEqual(buildDedupeKey({ ...b, now: new Date(T0.getTime() + EVENT_DEDUPE_WINDOW_MS.VIEW) }), k);
  for (const o of [{ type: "CLICK" }, { productVariationId: "v1" }, { sessionId: "s2" }, { productId: "p2" }]) assert.notEqual(buildDedupeKey({ ...b, ...o }), k);
  assert.equal(buildDedupeKey({ ...b, productVariationId: null }), buildDedupeKey({ ...b, productVariationId: undefined }));
});

test("windows: views are per visit, add-to-cart stays short so real repeats count", () => {
  assert.equal(EVENT_DEDUPE_WINDOW_MS.VIEW, 30 * 60_000);
  assert.ok(EVENT_DEDUPE_WINDOW_MS.ADD_TO_CART <= 5_000);
});

test("automated user agents are dropped, browsers are not", () => {
  for (const ua of ["Googlebot/2.1", "facebookexternalhit/1.1", "curl/8.0", "Lighthouse", "HeadlessChrome/120"]) assert.equal(isAutomatedUserAgent(ua), true, ua);
  for (const ua of ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120 Safari/537.36", "", undefined]) assert.equal(isAutomatedUserAgent(ua), false, String(ua));
});

test("order statuses: documented split is complete, disjoint and matches the schema enum", () => {
  const enumBody = /enum OrderStatus \{([^}]*)\}/.exec(schema)[1];
  const all = enumBody.split("\n").map((l) => l.trim()).filter((l) => /^[A-Z_]+$/.test(l));
  assert.deepEqual([...ORDERED_STATUSES, ...NOT_ORDERED_STATUSES].sort(), all.sort());
  assert.ok(!ORDERED_STATUSES.some((s) => NOT_ORDERED_STATUSES.includes(s)));
  for (const s of ["CANCELLED", "RETURNED", "FAILED_DELIVERY", "REFUNDED"]) assert.ok(NOT_ORDERED_STATUSES.includes(s));
});

test("range: default 30 days, date-only `to` is end of day, inverted / oversized / invalid rejected", () => {
  const d = resolveRange(undefined, undefined, T0);
  assert.ok(d.ok && T0 - d.from === 30 * 86_400_000 && d.to.getTime() === T0.getTime());
  const e = resolveRange("2026-11-01", "2026-11-30", T0);
  assert.ok(e.ok && e.to.toISOString() === "2026-12-01T00:00:00.000Z");
  assert.equal(resolveRange("2026-11-30", "2026-11-01", T0).ok, false);
  assert.equal(resolveRange("2024-01-01", "2026-11-01", T0).ok, false);
  assert.equal(resolveRange("nonsense", undefined, T0).ok, false);
});

test("product ids: trimmed, de-duplicated, capped, token-only", () => {
  assert.deepEqual(parseProductIds(" a, b ,a").ids, ["a", "b"]);
  assert.equal(parseProductIds("").ok, false);
  assert.equal(parseProductIds("a;DROP TABLE x").ok, false);
  assert.equal(parseProductIds(Array.from({ length: MAX_SUMMARY_PRODUCTS + 1 }, (_, i) => `p${i}`).join(",")).ok, false);
});

test("foldMetrics sums per key and never mixes VIEW with CLICK", () => {
  const m = foldMetrics(
    [{ key: "p1", type: "VIEW", count: 5 }, { key: "p1", type: "CLICK", count: 2 }, { key: "p1", type: "ADD_TO_CART", count: 1 }],
    [{ key: "p1", count: 3 }], [{ key: "p1", count: 4 }], ["p1", "p2"]);
  assert.deepEqual(m.get("p1"), { views: 5, clicks: 2, addToCart: 1, incompleteOrders: 3, orders: 4 });
  assert.deepEqual(m.get("p2"), { views: 0, clicks: 0, addToCart: 0, incompleteOrders: 0, orders: 0 });
});

test("RBAC: every admin route has Roles + product_analytics.view; the class is behind JwtAuthGuard; nothing admin is @Public", () => {
  assert.match(controller, /@UseGuards\(JwtAuthGuard\)/);
  assert.ok(!/@Public/.test(controller));
  const routes = controller.match(/@Get\(/g).length;
  assert.equal(routes, 2);
  assert.equal(controller.match(/@RequirePermissions\('product_analytics\.view'\)/g).length, routes);
  assert.equal(controller.match(/@Roles\(/g).length, routes);
  assert.ok(controller.indexOf("@Get('summary')") < controller.indexOf("@Get(':productId')"), "fixed path must precede :productId");
});

test("RBAC: permission exists in the catalog, Admin gets it by default, Staff does not", () => {
  assert.ok(PERMISSION_CATALOG.some((p) => p.key === "product_analytics.view"));
  assert.ok(DEFAULT_ROLE_PERMISSIONS.admin.includes("product_analytics.view"));
  assert.ok(!DEFAULT_ROLE_PERMISSIONS.staff.includes("product_analytics.view"));
});

test("the only public analytics route is the throttled, validated beacon", () => {
  const section = publicCtl.slice(publicCtl.indexOf("product-event") - 200);
  assert.match(section, /@Throttle\(/);
  assert.match(dto, /@IsIn\(/);
  assert.match(dto, /@Matches\(/);
  assert.ok(!/userAgent|referrer/i.test(dto.replace(/\/\/.*$/gm, "")), "client may not supply user agent / referrer");
});

test("privacy: no customer field is selected anywhere in the service, the table has none, responses omit sessionId", () => {
  assert.ok(!/contactEmail|contactPhone|customerId|customerPhone|customerEmail|shippingAddress|billing/i.test(service.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")));
  const model = /model ProductAnalyticsEvent \{[\s\S]*?\n\}/.exec(schema)[0];
  assert.ok(!/email|phone|ip|userAgent|customer|user\b/i.test(model.replace(/\/\/.*$/gm, "")));
  assert.ok(!/sessionId:\s*(x|r|e)\./.test(service) && !/select:[^}]*sessionId/.test(service));
});

test("migration: additive only (no DROP / ALTER of existing columns / DELETE / UPDATE / TRUNCATE), idempotent, sorted after everything that existed when it was written", () => {
  const sql = migration.replace(/--.*$/gm, "").replace(/ON (DELETE|UPDATE) (CASCADE|SET NULL)/g, "");
  assert.ok(!/\bDROP\b|\bTRUNCATE\b|\bDELETE\b|\bUPDATE\b/i.test(sql));
  const alters = sql.match(/ALTER TABLE "[a-z_]+"/g) ?? [];
  assert.ok(alters.every((a) => a === 'ALTER TABLE "product_analytics_events"'), "only the new table may be altered");
  assert.ok(/CREATE TABLE IF NOT EXISTS "product_analytics_events"/.test(sql));
  assert.ok(/CREATE INDEX IF NOT EXISTS "order_items_productId_orderId_idx"/.test(sql));
  assert.ok(/ON CONFLICT \("key"\) DO NOTHING/.test(sql) && /ON CONFLICT \("roleId", "permissionId"\) DO NOTHING/.test(sql));
  const all = readdirSync(new URL("../../../prisma/migrations", import.meta.url)).filter((n) => /^\d{14}_/.test(n)).sort();
  // MP15 final: later migrations (15A added 20270124010000_...) legitimately sort after this one, so "is the latest migration"
  // is NOT part of the contract. The contract is: it exists exactly once and sorts strictly after the migration that was
  // the latest when 14A shipped (so Prisma never sees it as out-of-order), and never before anything it was built on.
  assert.equal(all.filter((n) => n === migDir[0]).length, 1);
  assert.ok(all.indexOf(migDir[0]) > all.indexOf("20270122010000_user_structured_address"), "must sort after the 14A baseline migration");
  assert.ok(all.indexOf(migDir[0]) > all.indexOf("20270116010000_invoice_permissions"), "rbac tables it seeds into already exist by then");
});

test("schema matches migration: unique dedupeKey, the three indexes, relations with the intended delete rules", () => {
  const model = /model ProductAnalyticsEvent \{[\s\S]*?\n\}/.exec(schema)[0];
  assert.match(model, /dedupeKey\s+String\s+@unique/);
  assert.match(model, /@@index\(\[productId, eventType, createdAt\]\)/);
  assert.match(model, /@@index\(\[productVariationId, eventType, createdAt\], map: "product_analytics_events_productVariationId_eventType_createdAt"\)/);
  assert.match(model, /onDelete: Cascade/);
  assert.match(model, /onDelete: SetNull/);
  assert.match(migration, /ON DELETE CASCADE/);
  assert.match(migration, /ON DELETE SET NULL/);
});
