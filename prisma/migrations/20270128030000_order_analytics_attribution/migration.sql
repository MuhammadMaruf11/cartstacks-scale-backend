-- New orders may reference a server-validated, consent-marked analytics session.
-- Existing orders remain NULL; deleting analytics sessions detaches, never deletes, orders.
ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "analyticsSessionId" TEXT;

CREATE INDEX IF NOT EXISTS "orders_analyticsSessionId_idx"
  ON "orders"("analyticsSessionId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_analyticsSessionId_fkey'
  ) THEN
    ALTER TABLE "orders"
      ADD CONSTRAINT "orders_analyticsSessionId_fkey"
      FOREIGN KEY ("analyticsSessionId") REFERENCES "analytics_sessions"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
