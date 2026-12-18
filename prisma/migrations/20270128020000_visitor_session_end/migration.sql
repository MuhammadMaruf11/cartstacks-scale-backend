-- Session end is inferred when the server observes that the configured inactivity timeout elapsed.
-- Browser tab-close delivery is best-effort and is not used as the source of truth.
ALTER TABLE "analytics_sessions"
  ADD COLUMN IF NOT EXISTS "endedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "analytics_sessions_endedAt_idx"
  ON "analytics_sessions"("endedAt");
