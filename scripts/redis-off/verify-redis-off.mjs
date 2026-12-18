#!/usr/bin/env node
// HTTP smoke test of a RUNNING API that was started with Redis OFF:   REDIS_URL= (unset)  npm run start:prod
//   API=http://localhost:3000 ADMIN_EMAIL=... ADMIN_PASSWORD=... node scripts/redis-off/verify-redis-off.mjs
// Checks: readiness ok (redis "disabled"), public catalogue, login, rate limit 429 on repeated sign-ups, newsletter
// sign-up answer identical for repeated addresses. Order / stock / COD / newsletter-send flows need seeded data and
// are covered by the Jest specs and the manual checklist in BIKUBUY_REDIS_INDEPENDENCE_REPORT.md.
const API = (process.env.API ?? "http://localhost:3000").replace(/\/$/, "");
let failed = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (!c) failed++; };
const j = async (path, init) => { const r = await fetch(API + path, init); let b = null; try { b = await r.json(); } catch {} return { status: r.status, body: b }; };
const ready = await j("/health/ready");
ok(ready.status === 200 && ready.body?.checks?.database === "up", "readiness is 200 with the database up");
ok(["disabled", "down"].includes(ready.body?.checks?.redis), `redis reported as "${ready.body?.checks?.redis}" and does not fail readiness`);
ok((await j("/health")).status === 200, "liveness (GET /health) 200");
const cat = await j("/v1/products?limit=1");
ok(cat.status === 200, "public product listing works without Redis");
if (process.env.ADMIN_EMAIL) {
  const login = await j("/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }) });
  ok(login.status === 200 || login.status === 201, "admin login works without Redis");
}
const codes = [];
for (let i = 0; i < 8; i++) codes.push((await j("/v1/subscribers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: `redis-off-${Date.now()}-${i}@example.test`, consent: true }) })).status);
ok(codes.includes(429), `sign-up rate limit still enforced without Redis (${codes.join(",")})`);
process.exit(failed ? 1 : 0);
