// Reproducible check of the backup slot's advisory-lock behaviour against a REAL PostgreSQL + the project's Prisma.
// NOT executed in the delivery sandbox (no PostgreSQL there) - run it on your machine:
//
//   node scripts/backup/verify-advisory-lock.mjs
//
// Safe: it creates no tables and writes no rows. It only takes a transaction-scoped advisory lock on a TEST key
// (never the real backup key), so it cannot interfere with a running backup. Uses DATABASE_URL from .env.
//
// What it proves (each line prints PASS/FAIL):
//   1. $executeRaw`SELECT pg_advisory_xact_lock(k)` runs inside $transaction without a deserialisation error (the
//      form used by claimSlot()).
//   2. For comparison, whether $queryRaw of the SAME statement throws on this Prisma/PostgreSQL ("void" column).
//      This settles the $queryRaw-vs-$executeRaw question with evidence instead of opinion.
//   3. Mutual exclusion: while transaction A holds the lock, transaction B BLOCKS (pg_locks shows it waiting) and
//      only proceeds after A commits.
//   4. Release on ROLLBACK/failure: a transaction that throws releases the lock, so the next one is not blocked.
// Load .env when dotenv is available (it is not a declared dependency); otherwise DATABASE_URL must be exported.
await import('dotenv/config').catch(() => undefined);
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set (export it, or install dotenv).');
  process.exit(2);
}
import { PrismaClient } from '@prisma/client';

const KEY = 947_209_999; // test key; the real one (LOCK_KEY in backups.service.ts) is deliberately not used
const prisma = new PrismaClient();
const results = [];
const check = (name, ok, extra = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  - ' + extra : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitingForLock = async () =>
  Number(
    (
      await prisma.$queryRawUnsafe(
        `select count(*)::int as n from pg_locks where locktype='advisory' and not granted and objid = ${KEY}`,
      )
    )[0].n,
  );

try {
  const v = await prisma.$queryRawUnsafe('show server_version');
  console.log(`Server ${v[0].server_version}\n`);

  // 1. the exact form claimSlot() uses
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${KEY})`;
    });
    check('1. $executeRaw advisory lock inside $transaction', true);
  } catch (e) {
    check('1. $executeRaw advisory lock inside $transaction', false, e.message.split('\n')[0]);
  }

  // 2. informational comparison
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(${KEY})`;
    });
    console.log('INFO  2. $queryRaw of the same statement ALSO works on this Prisma/PostgreSQL (both forms are fine here).');
  } catch (e) {
    console.log(`INFO  2. $queryRaw of the same statement FAILS here: ${e.message.split('\n')[0]}`);
    console.log('      -> $executeRaw (the current code) is the correct choice; do not revert it.');
  }

  // 3. mutual exclusion
  let bEnteredAt = null;
  let aCommittedAt = null;
  const A = prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${KEY})`;
      await sleep(1500); // hold the lock
      aCommittedAt = Date.now();
    },
    { timeout: 20_000 },
  );
  await sleep(300);
  const B = prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${KEY})`;
      bEnteredAt = Date.now();
    },
    { timeout: 20_000 },
  );
  await sleep(500);
  const waiters = await waitingForLock();
  await Promise.all([A, B]);
  check('3a. second transaction was BLOCKED while the first held the lock', waiters >= 1, `waiting=${waiters}`);
  check('3b. second transaction only entered AFTER the first committed', bEnteredAt >= aCommittedAt);

  // 4. release on failure
  await prisma
    .$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${KEY})`;
      throw new Error('simulated backup failure inside the claim transaction');
    })
    .catch(() => undefined);
  const t0 = Date.now();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${KEY})`;
  });
  check('4. lock released after a failed (rolled-back) transaction', Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
} finally {
  await prisma.$disconnect();
}
const failed = results.filter((x) => !x).length;
console.log(`\n${failed === 0 ? 'ALL CHECKS PASSED' : failed + ' CHECK(S) FAILED'}`);
process.exit(failed === 0 ? 0 : 1);
