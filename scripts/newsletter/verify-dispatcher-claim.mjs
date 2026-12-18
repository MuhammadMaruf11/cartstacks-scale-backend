// Verifies the dispatcher's atomic claim against a REAL PostgreSQL. NOT executed in the delivery sandbox (no
// PostgreSQL there). Run on your machine:
//
//   node --experimental-strip-types scripts/newsletter/verify-dispatcher-claim.mjs
//
// (Node 22.6+; it imports the very SQL the dispatcher runs from src/modules/newsletter/newsletter.claim-sql.ts.)
//
// Safe: everything happens in a throw-away schema "nl_claim_test" that is dropped at the end; it never reads or
// writes your real newsletter tables (each worker transaction sets search_path to the scratch schema first).
// The scratch tables use plain text columns, so this verifies LOCKING / EXCLUSION logic, not your real column types.
//
// Proves:
//   1. concurrent workers claim DISJOINT recipients (no recipient is claimed twice)
//   2. a PAUSED campaign's recipients are never claimed; after resume they are
//   3. recipients that are not yet due (nextAttemptAt in the future) are not claimed
//   4. a claimed recipient is SENDING with attempts incremented and is not claimable again
//   5. restart recovery: a recipient stuck in SENDING (crashed worker) that MAY have been handed to the provider
//      becomes FAILED + outcomeUnknown and is never re-claimed (so never re-sent automatically); one that was never
//      handed over returns to PENDING; a recent SENDING one is left alone
//   6. claim OWNERSHIP (Prompt 2A): every claim gets a distinct token; the pause gate and the hand-back accept only the
//      exact token; a stale worker's token stops working after recovery + re-claim; the gate sets the hand-off mark
//      and refuses paused campaigns
await import('dotenv/config').catch(() => undefined);
import { PrismaClient } from '@prisma/client';
import { claimRecipientsSql, failStaleSendingSql, gateGroupSql, releaseToPendingSql, requeueUnhandedStaleSql } from '../../src/modules/newsletter/newsletter.claim-sql.ts';

if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set'); process.exit(2); }
if (process.env.NODE_ENV === 'production') { console.error('Refusing to run with NODE_ENV=production'); process.exit(2); }

const SCHEMA = 'nl_claim_test';
const WORKERS = 4;
const BATCH = 20;
const prisma = new PrismaClient();
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  - ' + extra : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// the shared statement takes `batch` from a constant; run it inside a transaction scoped to the scratch schema
const claimInTx = (hold = 0) =>
  prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${SCHEMA}`);
    const rows = await tx.$queryRaw(claimRecipientsSql(BATCH));
    if (hold) await sleep(hold); // keep the locks while the other workers run
    return rows;
  }, { timeout: 30_000 });

try {
  console.log(`Database: ${new URL(process.env.DATABASE_URL).host}\n`);
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await prisma.$executeRawUnsafe(`CREATE SCHEMA ${SCHEMA}`);
  await prisma.$executeRawUnsafe(`CREATE TABLE ${SCHEMA}.newsletter_campaigns (id text PRIMARY KEY, status text NOT NULL)`);
  await prisma.$executeRawUnsafe(`CREATE TABLE ${SCHEMA}.newsletter_recipients (
    id text PRIMARY KEY, "campaignId" text NOT NULL, target text NOT NULL, "subscriberId" text,
    status text NOT NULL DEFAULT 'PENDING', "lockedAt" timestamptz, attempts int NOT NULL DEFAULT 0, "nextAttemptAt" timestamptz,
    "outcomeUnknown" boolean NOT NULL DEFAULT false, "failureReason" text,
    "claimToken" text, "handoffAt" timestamptz,
    "manualRecipientId" text, "sourceType" text, "updatedAt" timestamptz NOT NULL DEFAULT now())`);
  // the audit/SSE event log the statements write into (same columns as migration 20261227010000)
  await prisma.$executeRawUnsafe(`CREATE TABLE ${SCHEMA}.newsletter_recipient_events (
    id bigserial PRIMARY KEY, "campaignId" text NOT NULL, "recipientId" text NOT NULL, type text NOT NULL, "fromStatus" text, "toStatus" text,
    attempt int, reason text, "providerMessageId" text, "actorId" text, "sourceType" text, "createdAt" timestamptz NOT NULL DEFAULT now())`);
  await prisma.$executeRawUnsafe(`INSERT INTO ${SCHEMA}.newsletter_campaigns VALUES ('run','PROCESSING'),('paused','PAUSED')`);
  await prisma.$executeRawUnsafe(`INSERT INTO ${SCHEMA}.newsletter_recipients (id,"campaignId",target)
    SELECT 'r' || i, 'run', 'u' || i || '@x.com' FROM generate_series(1,100) i`);
  await prisma.$executeRawUnsafe(`INSERT INTO ${SCHEMA}.newsletter_recipients (id,"campaignId",target)
    SELECT 'p' || i, 'paused', 'p' || i || '@x.com' FROM generate_series(1,10) i`);
  await prisma.$executeRawUnsafe(`INSERT INTO ${SCHEMA}.newsletter_recipients (id,"campaignId",target,"nextAttemptAt")
    SELECT 'f' || i, 'run', 'f' || i || '@x.com', now() + interval '1 hour' FROM generate_series(1,5) i`);

  // 1 + 4: concurrent workers
  const batches = await Promise.all(Array.from({ length: WORKERS }, (_, i) => claimInTx(i === 0 ? 800 : 0)));
  const ids = batches.flat().map((r) => r.id);
  check(`1. ${WORKERS} concurrent workers claimed disjoint recipients`, new Set(ids).size === ids.length, `${ids.length} claimed, ${new Set(ids).size} unique`);
  check('1b. each worker got a full batch while others held locks', batches.every((b) => b.length === BATCH), batches.map((b) => b.length).join('/'));
  check('2. nothing from the PAUSED campaign was claimed', !ids.some((i) => i.startsWith('p')));
  check('3. nothing that is not yet due was claimed', !ids.some((i) => i.startsWith('f')));
  const sending = await prisma.$queryRawUnsafe(`SELECT count(*)::int n, min(attempts) lo, max(attempts) hi FROM ${SCHEMA}.newsletter_recipients WHERE status='SENDING'`);
  check('4. claimed rows are SENDING with attempts = 1', sending[0].n === ids.length && sending[0].lo === 1 && sending[0].hi === 1);
  const again = await claimInTx();
  const toks = batches.flat().map((r) => r.claimToken);
  check('4a. every claimed row carries its own non-null token', toks.every(Boolean) && new Set(toks).size === toks.length);
  check('4b. already-claimed rows are not claimed again', again.every((r) => !ids.includes(r.id)), `${again.length} new rows`);

  // 2b: resume
  await prisma.$executeRawUnsafe(`UPDATE ${SCHEMA}.newsletter_campaigns SET status='PROCESSING' WHERE id='paused'`);
  await prisma.$executeRawUnsafe(`UPDATE ${SCHEMA}.newsletter_recipients SET status='SENT' WHERE "campaignId"='run'`);
  const resumed = await claimInTx();
  check('2b. after resume the formerly paused campaign IS claimed', resumed.length === 10 && resumed.every((r) => r.campaignId === 'paused'), `${resumed.length} claimed`);

  // 5: restart recovery
  await prisma.$executeRawUnsafe(`UPDATE ${SCHEMA}.newsletter_campaigns SET status='PROCESSING'`);
  await prisma.$executeRawUnsafe(`DELETE FROM ${SCHEMA}.newsletter_recipients`);
  await prisma.$executeRawUnsafe(`INSERT INTO ${SCHEMA}.newsletter_recipients (id,"campaignId",target,status,"lockedAt") VALUES
    ('stale','run','stale@x.com','SENDING', now() - interval '10 minutes'),
    ('fresh','run','fresh@x.com','SENDING', now() - interval '1 minute')`);
  const recovered = await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${SCHEMA}`);
    return tx.$queryRaw(failStaleSendingSql(5));
  });
  const after = await prisma.$queryRawUnsafe(`SELECT id, status, "outcomeUnknown" FROM ${SCHEMA}.newsletter_recipients ORDER BY id`);
  check('5. a stale SENDING recipient is recovered as FAILED + outcome unknown', recovered.length === 1 && after.find((r) => r.id === 'stale').status === 'FAILED' && after.find((r) => r.id === 'stale').outcomeUnknown === true);
  check('5b. a recent SENDING recipient is left alone', after.find((r) => r.id === 'fresh').status === 'SENDING');
  const reclaim = await claimInTx();
  check('5c. a recovered recipient is never claimed (and so never re-sent) automatically', reclaim.length === 0);

  // 5d: a stale row that was never handed over (token, no hand-off mark) is re-queued, not "unknown"
  await prisma.$executeRawUnsafe(`DELETE FROM ${SCHEMA}.newsletter_recipients`);
  await prisma.$executeRawUnsafe(`INSERT INTO ${SCHEMA}.newsletter_recipients (id,"campaignId",target,status,"lockedAt",attempts,"claimToken","handoffAt") VALUES
    ('never','run','n@x.com','SENDING', now() - interval '10 minutes', 1, 'T-old', NULL),
    ('handed','run','h@x.com','SENDING', now() - interval '10 minutes', 1, 'T-h', now() - interval '9 minutes')`);
  const inScratch = (fn) => prisma.$transaction(async (tx) => { await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${SCHEMA}`); return fn(tx); });
  await inScratch((tx) => tx.$queryRaw(requeueUnhandedStaleSql(5)));
  await inScratch((tx) => tx.$queryRaw(failStaleSendingSql(5)));
  const st = await prisma.$queryRawUnsafe(`SELECT id, status, "outcomeUnknown", "claimToken", attempts FROM ${SCHEMA}.newsletter_recipients ORDER BY id`);
  const g = (id) => st.find((r) => r.id === id);
  check('5d. never-handed stale row -> PENDING, token cleared, attempt returned, NOT unknown', g('never').status === 'PENDING' && g('never').claimToken === null && g('never').attempts === 0 && g('never').outcomeUnknown === false);
  check('5e. handed-off stale row -> FAILED + unknown, token cleared', g('handed').status === 'FAILED' && g('handed').outcomeUnknown === true && g('handed').claimToken === null);

  // 6: ownership
  await prisma.$executeRawUnsafe(`DELETE FROM ${SCHEMA}.newsletter_recipients`);
  await prisma.$executeRawUnsafe(`UPDATE ${SCHEMA}.newsletter_campaigns SET status='PROCESSING'`);
  await prisma.$executeRawUnsafe(`INSERT INTO ${SCHEMA}.newsletter_recipients (id,"campaignId",target) VALUES ('o1','run','o1@x.com'),('o2','run','o2@x.com')`);
  const first = await claimInTx();
  const t1 = Object.fromEntries(first.map((r) => [r.id, r.claimToken]));
  const gateIds = async (ids, toks) => (await inScratch((tx) => tx.$queryRaw(gateGroupSql(ids, toks)))).length;
  const releaseIds = async (ids, toks) => (await inScratch((tx) => tx.$queryRaw(releaseToPendingSql(ids, toks)))).length;
  check('6a. the exact token passes the gate and sets the hand-off mark', (await gateIds(['o1'], [t1.o1])) === 1
    && (await prisma.$queryRawUnsafe(`SELECT "handoffAt" FROM ${SCHEMA}.newsletter_recipients WHERE id='o1'`))[0].handoffAt !== null);
  check('6b. a wrong token is refused by the gate and by the hand-back', (await gateIds(['o2'], ['nope'])) === 0 && (await releaseIds(['o2'], ['nope'])) === 0);
  // worker 1 stalls; recovery + re-claim by worker 2
  await prisma.$executeRawUnsafe(`UPDATE ${SCHEMA}.newsletter_recipients SET "lockedAt" = now() - interval '10 minutes', "handoffAt" = NULL WHERE id='o2'`);
  await inScratch((tx) => tx.$queryRaw(requeueUnhandedStaleSql(5)));
  const second = await claimInTx();
  const o2new = second.find((r) => r.id === 'o2');
  check('6c. after recovery + re-claim the row has a NEW token', !!o2new && o2new.claimToken !== t1.o2);
  check('6d. the OLD token can no longer pass the gate or release the new claim', (await gateIds(['o2'], [t1.o2])) === 0 && (await releaseIds(['o2'], [t1.o2])) === 0
    && (await prisma.$queryRawUnsafe(`SELECT status FROM ${SCHEMA}.newsletter_recipients WHERE id='o2'`))[0].status === 'SENDING');
  await prisma.$executeRawUnsafe(`UPDATE ${SCHEMA}.newsletter_campaigns SET status='PAUSED' WHERE id='run'`);
  check('6e. the gate refuses rows of a paused campaign', (await gateIds(['o2'], [o2new.claimToken])) === 0);
  check('6f. the right token releases: one row handed back', (await releaseIds(['o2'], [o2new.claimToken])) === 1);
  // 7. AUDIT: every transition above wrote its event in the SAME statement (data-modifying CTE)
  const ev = await prisma.$queryRawUnsafe(`SELECT type, count(*)::int n FROM ${SCHEMA}.newsletter_recipient_events GROUP BY type`);
  const evN = (t) => ev.find((e) => e.type === t)?.n ?? 0;
  check('7a. CLAIMED events exist for claims', evN('CLAIMED') > 0, JSON.stringify(ev));
  check('7b. HANDED_OFF events exist for gate passes', evN('HANDED_OFF') > 0, JSON.stringify(ev));
  check('7c. RELEASED event written for the release', evN('RELEASED') >= 1, JSON.stringify(ev));
  check('7d. stale recovery wrote UNKNOWN_OUTCOME / REQUEUED events', evN('UNKNOWN_OUTCOME') + evN('REQUEUED') > 0, JSON.stringify(ev));
  const eventRows = await prisma.$queryRawUnsafe(`SELECT id FROM ${SCHEMA}.newsletter_recipient_events ORDER BY id`);
  check('7e. event ids are strictly increasing (usable as an SSE cursor)', eventRows.every((r, i) => i === 0 || BigInt(r.id) > BigInt(eventRows[i - 1].id)));
} catch (e) {
  console.error('ERROR', e.message);
  results.push(false);
} finally {
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
  await prisma.$disconnect();
}
const failed = results.filter((x) => !x).length;
console.log(`\n${failed === 0 ? 'ALL CHECKS PASSED' : failed + ' CHECK(S) FAILED'}`);
process.exit(failed === 0 ? 0 : 1);
