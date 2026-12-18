-- Visitor tracking locale metadata. Additive only; existing sessions remain NULL.
ALTER TABLE "analytics_sessions"
  ADD COLUMN IF NOT EXISTS "language" VARCHAR(35),
  ADD COLUMN IF NOT EXISTS "timezone" VARCHAR(64);
