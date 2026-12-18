#!/usr/bin/env node
// Live integration check of the checkout guarantees against a RUNNING backend + PostgreSQL (+ optional Redis/SMTP).
//   API_URL=http://localhost:3001/api PRODUCT_ID=... VARIATION_ID=... DELIVERY_ZONE_ID=... node scripts/checkout/verify-checkout-idempotency.mjs
// It places REAL test orders (COD). Run against a development/staging database only. Exit code 0 = all assertions held.
import { randomUUID } from "node:crypto";
const { API_URL, PRODUCT_ID, VARIATION_ID, DELIVERY_ZONE_ID } = process.env;
if (!API_URL || !PRODUCT_ID || !DELIVERY_ZONE_ID) { console.error("Set API_URL, PRODUCT_ID, DELIVERY_ZONE_ID (and VARIATION_ID if the product has variations)"); process.exit(2); }
const phone = "017" + String(Math.floor(Math.random() * 1e8)).padStart(8, "0");
const body = (key, over = {}) => ({
  customerName: "Checkout Verify", customerPhone: phone, customerEmail: process.env.TEST_EMAIL || undefined,
  shippingAddress: "Test House, Test Road, Dhaka", deliveryZoneId: DELIVERY_ZONE_ID, idempotencyKey: key,
  items: [{ productId: PRODUCT_ID, ...(VARIATION_ID ? { productVariationId: VARIATION_ID } : {}), quantity: 1 }], ...over,
});
const post = async (b) => { const r = await fetch(`${API_URL}/orders`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }); return { status: r.status, json: await r.json().catch(() => ({})) }; };
let failed = 0; const check = (ok, msg) => { console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`); if (!ok) failed++; };

const key = randomUUID();
const burst = await Promise.all(Array.from({ length: 10 }, () => post(body(key))));        // double-click / parallel retry
const ids = new Set(burst.filter((r) => r.status < 300).map((r) => (r.json.data ?? r.json).id));
check(burst.every((r) => r.status === 201 || r.status === 200), `10 parallel submits with one key all succeed (statuses: ${[...new Set(burst.map((r) => r.status))]})`);
check(ids.size === 1, `…and all return the SAME order (${[...ids].join(",")})`);
const retry = await post(body(key));                                                       // "lost response" retry
check(retry.status < 300 && ids.has((retry.json.data ?? retry.json).id), "later retry with the same key returns the original order (not 'already placed', not 500)");
const reuse = await post(body(key, { customerPhone: "01999999999" }));
check(reuse.status === 409 && reuse.json.code === "IDEMPOTENCY_KEY_REUSED", "same key with another phone is refused (409 IDEMPOTENCY_KEY_REUSED)");
const fresh = await post(body(randomUUID()));
check(fresh.status < 300 && !ids.has((fresh.json.data ?? fresh.json).id), "a genuine new checkout (new key) creates a NEW order");
console.log("\nManual follow-ups (need DB access): stock for the variation must have dropped by exactly 2 (one per distinct order);");
console.log("  SELECT status, count(*) FROM background_jobs WHERE queue='order-email' GROUP BY 1;   -- PENDING/DONE rows, DEAD must be 0");
console.log("  Inbox check requires real SMTP: set TEST_EMAIL and confirm the message arrives (job DONE != inbox delivery).");
process.exit(failed ? 1 : 0);
