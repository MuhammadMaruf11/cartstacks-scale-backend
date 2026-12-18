-- REDIS-INDEPENDENT V1: durable PostgreSQL job queue (replaces BullMQ) + shared rate-limit counters.
-- ADDITIVE ONLY (two new tables + indexes). Safe to apply with the app running. Rollback (loses only queued jobs / counters):
--   DROP TABLE background_jobs; DROP TABLE rate_limit_counters;

CREATE TABLE IF NOT EXISTS "background_jobs" (
  "id" TEXT NOT NULL,
  "queue" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  -- PENDING (waiting / scheduled) | RUNNING (claimed) | DONE (kept briefly) | DEAD (attempts exhausted: kept for an operator)
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "dedupeKey" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts" INTEGER NOT NULL DEFAULT 3,
  "backoffMs" INTEGER NOT NULL DEFAULT 5000,
  "runAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lockedAt" TIMESTAMP(3),
  "claimToken" TEXT,
  "lastError" TEXT,
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "background_jobs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "background_jobs_status_runAt_idx" ON "background_jobs"("status", "runAt");
CREATE INDEX IF NOT EXISTS "background_jobs_queue_status_idx" ON "background_jobs"("queue", "status");
-- one ACTIVE job per dedupe key (a finished job does not block the same logical job later). Partial index: raw SQL only.
CREATE UNIQUE INDEX IF NOT EXISTS "background_jobs_dedupeKey_active_key" ON "background_jobs"("dedupeKey") WHERE "dedupeKey" IS NOT NULL AND "status" IN ('PENDING', 'RUNNING');

CREATE TABLE IF NOT EXISTS "rate_limit_counters" (
  "key" TEXT NOT NULL,
  "hits" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "blockedUntil" TIMESTAMP(3),
  CONSTRAINT "rate_limit_counters_pkey" PRIMARY KEY ("key")
);
CREATE INDEX IF NOT EXISTS "rate_limit_counters_expiresAt_idx" ON "rate_limit_counters"("expiresAt");
