#!/usr/bin/env node
// Verifies the PostgreSQL job queue + shared rate-limit SQL against a DISPOSABLE PostgreSQL (migration applied).
//   DATABASE_URL=postgresql://... node scripts/redis-off/verify-jobs-queue.mjs
// Proves: partial-unique dedupe, FOR UPDATE SKIP LOCKED (two concurrent claimers never get the same job), exact-token
// completion, stale recovery, atomic rate-limit counter. Writes only rows prefixed "verify-"; cleans up after itself.
import { PrismaClient, Prisma } from "@prisma/client";
const db = new PrismaClient();
let failed = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (!c) failed++; };
const ins = (id, key) => db.$queryRaw(Prisma.sql`INSERT INTO background_jobs (id, queue, name, payload, "dedupeKey", "updatedAt") VALUES (${id}, 'verify-q', 'n', '{}'::jsonb, ${key}, now())
  ON CONFLICT ("dedupeKey") WHERE "dedupeKey" IS NOT NULL AND status IN ('PENDING','RUNNING') DO NOTHING RETURNING id`);
const claim = (n) => db.$queryRaw(Prisma.sql`UPDATE background_jobs j SET status='RUNNING', attempts=j.attempts+1, "lockedAt"=now(), "claimToken"=gen_random_uuid()::text
  WHERE j.id IN (SELECT id FROM background_jobs WHERE status='PENDING' AND "runAt"<=now() AND queue='verify-q' ORDER BY "createdAt" LIMIT ${n} FOR UPDATE SKIP LOCKED) RETURNING j.id, j."claimToken"`);
try {
  await db.$executeRaw`DELETE FROM background_jobs WHERE queue='verify-q'`;
  ok((await ins("verify-1", "verify-k")).length === 1, "first enqueue with a dedupe key inserts");
  ok((await ins("verify-2", "verify-k")).length === 0, "second enqueue with the same ACTIVE key is a no-op");
  const [c1] = await claim(1);
  ok(!!c1 && (await ins("verify-3", "verify-k")).length === 0, "a RUNNING job still blocks its dedupe key");
  await db.$executeRaw`UPDATE background_jobs SET status='DONE' WHERE id='verify-1'`;
  ok((await ins("verify-4", "verify-k")).length === 1, "after DONE the same logical job can be enqueued again");
  await db.$executeRaw`DELETE FROM background_jobs WHERE queue='verify-q'`;
  for (let i = 0; i < 40; i++) await ins(`verify-b${i}`, null);
  const [a, b] = await Promise.all([claim(30), claim(30)]);
  const ids = [...a, ...b].map((r) => r.id);
  ok(ids.length === 40 && new Set(ids).size === 40, `two concurrent claimers split 40 jobs with no overlap (${a.length}+${b.length})`);
  const tok = a[0];
  const wrong = await db.$executeRaw`UPDATE background_jobs SET status='DONE' WHERE id=${tok.id} AND "claimToken"='wrong' AND status='RUNNING'`;
  const right = await db.$executeRaw`UPDATE background_jobs SET status='DONE' WHERE id=${tok.id} AND "claimToken"=${tok.claimToken} AND status='RUNNING'`;
  ok(wrong === 0 && right === 1, "completion requires the exact claim token");
  await db.$executeRaw`UPDATE background_jobs SET "lockedAt"=now()-interval '11 minutes' WHERE status='RUNNING' AND queue='verify-q'`;
  const rec = await db.$executeRaw`UPDATE background_jobs SET status=CASE WHEN attempts>="maxAttempts" THEN 'DEAD' ELSE 'PENDING' END, "claimToken"=NULL, "lockedAt"=NULL WHERE status='RUNNING' AND "lockedAt" < now() - (600000 * interval '1 millisecond') AND queue='verify-q'`;
  ok(rec === 39, `stale RUNNING jobs are recovered (${rec})`);
  const hit = () => db.$queryRaw(Prisma.sql`INSERT INTO rate_limit_counters ("key", hits, "expiresAt") VALUES ('verify-rl', 1, now() + interval '60 seconds')
    ON CONFLICT ("key") DO UPDATE SET hits = CASE WHEN rate_limit_counters."expiresAt" <= now() THEN 1 ELSE rate_limit_counters.hits + 1 END,
    "expiresAt" = CASE WHEN rate_limit_counters."expiresAt" <= now() THEN now() + interval '60 seconds' ELSE rate_limit_counters."expiresAt" END RETURNING hits`);
  await db.$executeRaw`DELETE FROM rate_limit_counters WHERE "key"='verify-rl'`;
  const res = await Promise.all(Array.from({ length: 50 }, hit));
  ok(Math.max(...res.map((r) => r[0].hits)) === 50 && new Set(res.map((r) => r[0].hits)).size === 50, "50 concurrent rate-limit hits are counted exactly (1..50, no lost update)");
} finally {
  await db.$executeRaw`DELETE FROM background_jobs WHERE queue='verify-q'`;
  await db.$executeRaw`DELETE FROM rate_limit_counters WHERE "key"='verify-rl'`;
  await db.$disconnect();
}
process.exit(failed ? 1 : 0);
