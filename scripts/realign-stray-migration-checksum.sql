-- *** MODIFIES _prisma_migrations. NOT part of any automatic deployment. Do NOT run unless ALL are true: ***
--   1. scripts/sql/migration-history-diagnostic.sql ran on THIS database and Q9 says
--      "APPLIED_WITH_ORIGINAL_CHECKSUM ..." or "APPLIED_WITH_N_VARIANT_CHECKSUM ..." (file edited after it was applied);
--   2. the owner chose Path A in BIKUBUY_MIGRATION_RECOVERY.md (accept the edited file for this database);
--   3. a verified pg_dump -Fc backup of THIS database exists (see docs/BACKUP_AND_RESTORE.md).
-- Accepted OLD checksums (exactly these two, both documented in BIKUBUY_MIGRATION_RECOVERY.md):
--   ORIGINAL_SHIPPED 7ee8e1c919403bde0c4184703f03793b334650e5a1e9005756bcc07c53c42d6b
--   N_VARIANT        d922ff889b3cdc25fa53b6c06d7fe8b7ff3b3b933c4b40541675e11019de4a2f
-- The checksum is always set to the verified current file hash 46d46fa4ca97efefaac867429707868c6feba0f29d55102bd2be6ca345f1652e.
-- Refuses (changes nothing): unknown checksum, missing row, duplicate rows, unfinished/rolled-back row, any other
-- migration name. Updates exactly one row of exactly one migration; idempotent (already current = no-op).
-- It refuses to run without the explicit confirmation variable:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v i_have_a_verified_backup=yes -f scripts/realign-stray-migration-checksum.sql
\if :{?i_have_a_verified_backup}
\else
  \echo 'ABORTED: pass -v i_have_a_verified_backup=yes only after reading BIKUBUY_MIGRATION_RECOVERY.md'
  \quit
\endif
SELECT :'i_have_a_verified_backup' = 'yes' AS confirmed \gset
\if :confirmed
\else
  \echo 'ABORTED: i_have_a_verified_backup must be exactly yes'
  \quit
\endif
-- One-off, guarded. Run ONLY on a database that already applied the old version of
-- 20261027180000_add_delivery_weight_bands, AFTER a pg_dump -Fc backup.
-- Updates exactly one stored checksum so Prisma accepts the corrected file. Touches nothing else.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/realign-stray-migration-checksum.sql
BEGIN;
DO $$
DECLARE
  n int; cur text; unfinished int; changed int;
  mig        constant text := '20261027180000_add_delivery_weight_bands';
  old_orig   constant text := '7ee8e1c919403bde0c4184703f03793b334650e5a1e9005756bcc07c53c42d6b'; -- ORIGINAL_SHIPPED
  old_nvar   constant text := 'd922ff889b3cdc25fa53b6c06d7fe8b7ff3b3b933c4b40541675e11019de4a2f'; -- N_VARIANT
  new_sum    constant text := '46d46fa4ca97efefaac867429707868c6feba0f29d55102bd2be6ca345f1652e'; -- current file
BEGIN
  SELECT count(*), max(checksum), count(*) FILTER (WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL)
    INTO n, cur, unfinished
    FROM "_prisma_migrations" WHERE migration_name = mig;
  IF n = 0 THEN RAISE EXCEPTION 'no history row for %, nothing to realign (refusing)', mig; END IF;
  IF n > 1 THEN RAISE EXCEPTION 'expected exactly 1 history row for %, found % (refusing)', mig, n; END IF;
  IF unfinished <> 0 THEN RAISE EXCEPTION '% is not in the applied state (failed, unfinished or rolled back); refusing', mig; END IF;
  IF cur = new_sum THEN RAISE NOTICE 'already realigned, nothing to do'; RETURN; END IF;
  IF cur NOT IN (old_orig, old_nvar) THEN RAISE EXCEPTION 'unknown checksum %, only the two documented old checksums are accepted (refusing)', cur; END IF;
  UPDATE "_prisma_migrations" SET checksum = new_sum
   WHERE migration_name = mig AND checksum IN (old_orig, old_nvar);
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN RAISE EXCEPTION 'expected to update exactly 1 row, updated % (rolling back)', changed; END IF;
  RAISE NOTICE 'checksum realigned from % to current', CASE WHEN cur = old_orig THEN 'ORIGINAL_SHIPPED' ELSE 'N_VARIANT' END;
END $$;
COMMIT;
