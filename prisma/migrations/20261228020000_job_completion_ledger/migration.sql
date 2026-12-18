-- Cross-backend idempotency for background jobs (BullMQ <-> PostgreSQL queue). ADDITIVE. Rollback: DROP TABLE job_completions;
-- A job instance (one id generated at enqueue time, identical on every copy) is recorded after its handler succeeds, so a copy that
-- reaches the other backend during a Redis outage / recovery is skipped instead of running twice.
CREATE TABLE IF NOT EXISTS "job_completions" (
  "key" TEXT NOT NULL,
  "completedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "job_completions_pkey" PRIMARY KEY ("key")
);
CREATE INDEX IF NOT EXISTS "job_completions_completedAt_idx" ON "job_completions"("completedAt");
