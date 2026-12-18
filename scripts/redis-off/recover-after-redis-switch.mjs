#!/usr/bin/env node
// Post-Redis-provider-switch recovery report (READ-ONLY by default). Never touches Redis, never flushes anything.
//   DATABASE_URL=postgresql://... node scripts/redis-off/recover-after-redis-switch.mjs            report only
//   DATABASE_URL=postgresql://... node scripts/redis-off/recover-after-redis-switch.mjs --requeue  also re-queue stranded jobs
//
// WHY: when Redis was healthy, JobsService RELAYED outbox rows from PostgreSQL into BullMQ and marked the PostgreSQL row
// DONE with lastError = 'relayed to BullMQ'. If that BullMQ job then lived only in the old provider (never ran), the
// PostgreSQL row looks finished but the e-mail was never sent. The completion ledger (job_completions) is written only
// after a handler succeeded, so "relayed AND no ledger row" identifies exactly those jobs.
//
// --requeue sets those rows back to PENDING. This is safe against duplicate e-mails: JobsService.execute() looks the job
// id up in job_completions before running, so a job that DID run is skipped. Rows whose dedupe key is already held by
// another active job are skipped and listed. Retention limits apply: DONE rows are deleted after 3 days and ledger rows
// after 7 days, so run this soon after the switch.
//
// NOT recoverable from PostgreSQL: status-change e-mails (shipped/delivered/...) and campaign reminders that were added
// DIRECTLY to BullMQ while Redis was healthy and never ran. Those need an admin to re-trigger (see the report output).
// Newsletter delivery never used Redis: its recipient rows are in PostgreSQL and the dispatcher keeps working.
import { PrismaClient, Prisma } from "@prisma/client";

const requeue = process.argv.includes("--requeue");
const db = new PrismaClient();
const line = (s = "") => console.log(s);
try {
  line(`Mode: ${requeue ? "REPORT + REQUEUE" : "REPORT ONLY (no writes)"}`);

  const byStatus = await db.$queryRaw(Prisma.sql`SELECT queue, status, count(*)::int AS n FROM background_jobs GROUP BY queue, status ORDER BY queue, status`);
  line("\n== background_jobs by queue/status ==");
  for (const r of byStatus) line(`${r.queue.padEnd(18)} ${r.status.padEnd(8)} ${r.n}`);

  const dead = await db.$queryRaw(Prisma.sql`SELECT id, queue, "dedupeKey", attempts, left("lastError", 120) AS err FROM background_jobs WHERE status = 'DEAD' ORDER BY "updatedAt" DESC LIMIT 50`);
  line(`\n== DEAD jobs (attempts exhausted; need an operator): ${dead.length} ==`);
  for (const r of dead) line(`${r.id}  ${r.queue}  ${r.dedupeKey ?? "-"}  attempts=${r.attempts}  ${r.err ?? ""}`);

  const stranded = await db.$queryRaw(Prisma.sql`
    SELECT b.id, b.queue, b."dedupeKey", b."completedAt"
      FROM background_jobs b
     WHERE b.status = 'DONE' AND b."lastError" = 'relayed to BullMQ'
       AND NOT EXISTS (SELECT 1 FROM job_completions c WHERE c."key" = b.id)
     ORDER BY b."completedAt"`);
  line(`\n== Relayed to the old Redis but never completed (stranded): ${stranded.length} ==`);
  for (const r of stranded) line(`${r.id}  ${r.queue}  ${r.dedupeKey ?? "-"}  relayed ${new Date(r.completedAt).toISOString()}`);

  if (requeue && stranded.length) {
    let ok = 0;
    const skipped = [];
    for (const r of stranded) {
      try {
        const n = await db.$executeRaw(Prisma.sql`UPDATE background_jobs SET status='PENDING', attempts=0, "runAt"=now(), "completedAt"=NULL, "lockedAt"=NULL, "claimToken"=NULL, "lastError"='requeued after Redis provider switch', "updatedAt"=now() WHERE id=${r.id} AND status='DONE' AND "lastError"='relayed to BullMQ'`);
        ok += n;
      } catch (e) {
        skipped.push(`${r.id} (${String(e.message).split("\n").pop().slice(0, 100)})`);
      }
    }
    line(`\nRe-queued ${ok} job(s).${skipped.length ? ` Skipped ${skipped.length}:` : ""}`);
    for (const s of skipped) line(`  ${s}`);
  } else if (stranded.length) {
    line("\nRe-run with --requeue to put these back in the queue (duplicate-safe: the completion ledger is checked before every run).");
  }

  const orders = await db.$queryRaw(Prisma.sql`
    SELECT count(*)::int AS n FROM orders o
     WHERE o."customerEmail" IS NOT NULL AND o."createdAt" > now() - interval '3 days'
       AND NOT EXISTS (SELECT 1 FROM background_jobs b WHERE b."dedupeKey" = 'order-email:' || o.id || ':order-placed')`);
  line(`\n== Orders (last 3 days) with an e-mail address but NO order-placed job row: ${orders[0].n} ==`);
  line("   (older rows may already be cleaned up by retention; 0 is expected for orders placed after the outbox change)");

  const nl = await db.$queryRaw(Prisma.sql`
    SELECT c.id, left(c.subject, 50) AS subject, c.status AS campaign,
           count(*) FILTER (WHERE r.status = 'PENDING')::int AS pending,
           count(*) FILTER (WHERE r.status = 'SENDING')::int AS sending,
           count(*) FILTER (WHERE r.status = 'FAILED')::int AS failed
      FROM newsletter_campaigns c JOIN newsletter_recipients r ON r."campaignId" = c.id
     GROUP BY c.id HAVING count(*) FILTER (WHERE r.status IN ('PENDING','SENDING','FAILED')) > 0
     ORDER BY c."createdAt" DESC LIMIT 20`);
  line(`\n== Newsletter campaigns with unsent recipients (PostgreSQL-driven, independent of Redis): ${nl.length} ==`);
  for (const r of nl) line(`${r.id}  [${r.campaign}]  pending=${r.pending} sending=${r.sending} failed=${r.failed}  "${r.subject}"`);
  line("   PENDING rows are sent automatically by the dispatcher. FAILED rows: use the admin 'retry failed' action.");
} finally {
  await db.$disconnect();
}
