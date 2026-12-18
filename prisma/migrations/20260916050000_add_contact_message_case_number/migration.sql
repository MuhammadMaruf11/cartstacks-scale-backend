-- Add caseNumber as nullable first, backfill existing rows with a
-- deterministic-but-unique value derived from each row's own id (already
-- unique), then tighten to NOT NULL + UNIQUE. Doing it as one ALTER ...
-- NOT NULL UNIQUE straight away would fail on any table that already has
-- rows, since there'd be no value to put in them.
ALTER TABLE "contact_messages" ADD COLUMN "caseNumber" TEXT;

UPDATE "contact_messages"
SET "caseNumber" = 'CASE-' || to_char("createdAt", 'YYYYMMDD') || '-' || upper(substr(md5("id"::text), 1, 6))
WHERE "caseNumber" IS NULL;

ALTER TABLE "contact_messages" ALTER COLUMN "caseNumber" SET NOT NULL;
CREATE UNIQUE INDEX "contact_messages_caseNumber_key" ON "contact_messages"("caseNumber");
