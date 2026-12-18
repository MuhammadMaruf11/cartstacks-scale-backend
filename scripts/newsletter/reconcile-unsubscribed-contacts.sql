-- ============================================================================================================
-- OPTIONAL, ONE-OFF, REVIEWABLE reconciliation: contacts that have an ACTIVE unsubscribe suppression but whose
-- consentStatus is still not WITHDRAWN.
--
-- WHEN IS THIS NEEDED?  Only on a database where marketing_suppressions already holds unsubscribe rows that were
-- written by a build WITHOUT the "unsubscribe also withdraws the contact" rule. The migration that creates
-- marketing_suppressions / consentStatus / withdrawnAt (20261224010000_newsletter_consent_and_suppression) had never
-- been applied anywhere when this script was written, so a database that went straight to the current code does NOT
-- need it (the current code withdraws the contact at unsubscribe time). This is NOT a Prisma migration and is NOT
-- run automatically.
--
-- SAFETY
--  * Never touches marketing_suppressions (nothing is removed, lifted or weakened).
--  * Never sets OPTED_IN, never writes consent evidence (consentAt / consentSource / consentNote are untouched).
--  * Only moves a contact TO 'WITHDRAWN' (the restrictive direction). Idempotent: a second run changes 0 rows.
--  * Only ACTIVE (liftedAt IS NULL) suppressions with reason UNSUBSCRIBED count. ADMIN_BLOCK rows are ignored
--    (they already block sending). A suppression that was lifted by an audited re-consent is ignored.
--  * withdrawnAt = the time of the earliest matching unsubscribe (a true fact from the suppression row).
--  * Writes no audit-log rows (the suppression row itself is the evidence). Not verified against PostgreSQL by the
--    author (no database was available): REHEARSE ON A RESTORED COPY FIRST.
--
-- HOW TO RUN   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/newsletter/reconcile-unsubscribed-contacts.sql
--   Step 1 (below) is read-only. Step 2 runs inside a transaction that ENDS WITH ROLLBACK: it shows how many rows
--   it WOULD change. To really apply it, change the final ROLLBACK to COMMIT after reviewing the output.
-- ============================================================================================================

-- Step 1: preview (read-only)
SELECT s.id, s."consentStatus", min(m."createdAt") AS unsubscribed_at, array_agg(DISTINCT m.channel) AS channels
  FROM subscribers s
  JOIN marketing_suppressions m
    ON m."liftedAt" IS NULL AND m.reason = 'UNSUBSCRIBED'
   AND ( (m.channel = 'EMAIL' AND (lower(s.email) = m.target OR m.target = ANY (s."extraEmails")))
      OR (m.channel IN ('WHATSAPP', 'SMS') AND s.phone = m.target) )
 WHERE s."consentStatus" <> 'WITHDRAWN'
 GROUP BY s.id, s."consentStatus"
 ORDER BY unsubscribed_at;

-- Step 2: apply (rolled back unless you change ROLLBACK to COMMIT)
BEGIN;
WITH hits AS (
  SELECT s.id, min(m."createdAt") AS unsubscribed_at
    FROM subscribers s
    JOIN marketing_suppressions m
      ON m."liftedAt" IS NULL AND m.reason = 'UNSUBSCRIBED'
     AND ( (m.channel = 'EMAIL' AND (lower(s.email) = m.target OR m.target = ANY (s."extraEmails")))
        OR (m.channel IN ('WHATSAPP', 'SMS') AND s.phone = m.target) )
   WHERE s."consentStatus" <> 'WITHDRAWN'
   GROUP BY s.id
)
UPDATE subscribers s
   SET "consentStatus" = 'WITHDRAWN', "withdrawnAt" = h.unsubscribed_at
  FROM hits h
 WHERE s.id = h.id AND s."consentStatus" <> 'WITHDRAWN';
-- the statement above prints "UPDATE <n>": n is the number of contacts reconciled
ROLLBACK;  -- <- change to COMMIT only after reviewing the preview and the count
