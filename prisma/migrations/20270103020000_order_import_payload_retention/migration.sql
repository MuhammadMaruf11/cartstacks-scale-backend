-- Phase 09 retention: remember WHEN an import row's raw/normalized payload was scrubbed.
-- ADDITIVE and safe for existing records: one nullable column, no default rewrite, no data change. Existing rows keep
-- their payloads until the retention job (OrderImportRetentionService) scrubs them under the 90 / 30 day policy.
ALTER TABLE "order_import_rows" ADD COLUMN IF NOT EXISTS "payloadScrubbedAt" TIMESTAMP(3);
