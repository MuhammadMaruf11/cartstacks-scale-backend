-- NOTE (Finalization Serial 01): SUPERSEDED by scripts/sql/migration-history-diagnostic.sql, which covers the whole
-- history (failed/duplicate/missing/pending/checksum) and the disputed migration. This older file assumed the stray
-- migration.sql still contained a DELETE of a history row; the file in the repository no longer does. Kept for reference.
-- READ-ONLY. Classifies ONE database for the migration-history decision (Serial 01 closure).
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migration-history-preflight.sql
-- Run it once per database that will ever deploy this code (local, staging, production, CI, teammates),
-- WITHOUT changing anything first. It only SELECTs. Send the output to the owner/engineer deciding the path.
--
-- Two history names matter:
--   STRAY  20261027180000_add_delivery_weight_bands            (folder exists; its SQL contains the DELETE)
--   TARGET 20261027180000_add_delivery_weight_and_platform_fee (the name the DELETE removes; NO folder exists)
-- The file checksum Prisma would compare against is the SHA-256 of the shipped migration.sql:
--   sha256sum prisma/migrations/20261027180000_add_delivery_weight_bands/migration.sql
\set ON_ERROR_STOP on
SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS has_history \gset
\if :has_history
  \echo '== rows for the two names (empty result = no row)'
  SELECT migration_name,
         CASE WHEN rolled_back_at IS NOT NULL THEN 'ROLLED_BACK'
              WHEN finished_at IS NULL THEN 'FAILED_OR_RUNNING'
              ELSE 'APPLIED' END AS state,
         started_at, finished_at, applied_steps_count, checksum
    FROM _prisma_migrations
   WHERE migration_name IN ('20261027180000_add_delivery_weight_bands',
                            '20261027180000_add_delivery_weight_and_platform_fee')
   ORDER BY migration_name;
  \echo '== any failed / unfinished migration (any name) - these block `prisma migrate deploy`'
  SELECT migration_name, started_at FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL;
  \echo '== classification'
  SELECT
    CASE WHEN EXISTS (SELECT 1 FROM _prisma_migrations WHERE migration_name='20261027180000_add_delivery_weight_bands' AND finished_at IS NOT NULL AND rolled_back_at IS NULL)
         THEN 'STRAY_APPLIED  (-> its checksum is stored; do NOT edit the file; Path K)'
         WHEN EXISTS (SELECT 1 FROM _prisma_migrations WHERE migration_name='20261027180000_add_delivery_weight_bands' AND finished_at IS NULL AND rolled_back_at IS NULL)
         THEN 'STRAY_FAILED   (-> resolve first, see BIKUBUY_MIGRATION_RECOVERY.md; Path K or R after it is rolled back)'
         WHEN EXISTS (SELECT 1 FROM _prisma_migrations WHERE migration_name='20261027180000_add_delivery_weight_bands' AND rolled_back_at IS NOT NULL)
         THEN 'STRAY_ROLLED_BACK (-> never applied; Path R is safe for this database)'
         ELSE 'STRAY_NOT_RECORDED (-> never applied here; Path R is safe for this database)' END AS stray,
    CASE WHEN EXISTS (SELECT 1 FROM _prisma_migrations WHERE migration_name='20261027180000_add_delivery_weight_and_platform_fee' AND finished_at IS NOT NULL AND rolled_back_at IS NULL)
         THEN 'TARGET_APPLIED (-> DANGER if the stray is still pending: its DELETE would erase this history row)'
         WHEN EXISTS (SELECT 1 FROM _prisma_migrations WHERE migration_name='20261027180000_add_delivery_weight_and_platform_fee' AND finished_at IS NULL AND rolled_back_at IS NULL)
         THEN 'TARGET_FAILED  (-> deploy is blocked with P3009 until resolved)'
         WHEN EXISTS (SELECT 1 FROM _prisma_migrations WHERE migration_name='20261027180000_add_delivery_weight_and_platform_fee')
         THEN 'TARGET_ROLLED_BACK'
         ELSE 'TARGET_NOT_RECORDED' END AS target;
\else
  \echo 'No _prisma_migrations table: this is a NEW database. Nothing to decide; Path R or K are both safe.'
\endif
\echo '== current column types (what the data actually looks like)'
SELECT table_name||'.'||column_name AS col, data_type, numeric_precision, numeric_scale
  FROM information_schema.columns
 WHERE (table_name='delivery_charges' AND column_name IN ('useWeightBands','bandFirstCharge','bandSecondCharge','bandExtraCharge'))
    OR (table_name='orders' AND column_name='platformFee')
 ORDER BY 1;
