-- PHASE 12B: newsletter subscriber CSV export & import. ADDITIVE ONLY and idempotent.
--   * subscriber_import_batches : new table holding the preview/confirm/retry state of a CSV import (cleaned rows only).
--   * newsletter.import_contacts / newsletter.export_contacts permission rows, granted to the super-admin and the
--     default admin role only. Staff and every custom role are NOT touched: grant them from the Roles screen.
-- No existing table, column, row, index or constraint is modified or removed. The subscribers table, consent evidence,
-- suppressions, campaigns, orders, payments and inventory are not touched.

CREATE TABLE IF NOT EXISTS "subscriber_import_batches" (
    "id" TEXT NOT NULL,
    "fileName" VARCHAR(255) NOT NULL,
    "fileHash" VARCHAR(64) NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "status" VARCHAR(30) NOT NULL DEFAULT 'PREVIEWED',
    "totalRows" INTEGER NOT NULL DEFAULT 0,
    "validRows" INTEGER NOT NULL DEFAULT 0,
    "invalidRows" INTEGER NOT NULL DEFAULT 0,
    "createdRows" INTEGER NOT NULL DEFAULT 0,
    "updatedRows" INTEGER NOT NULL DEFAULT 0,
    "unchangedRows" INTEGER NOT NULL DEFAULT 0,
    "failedRows" INTEGER NOT NULL DEFAULT 0,
    "warnings" JSONB,
    "summary" JSONB,
    "rows" JSONB NOT NULL DEFAULT '[]',
    "lockedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscriber_import_batches_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "subscriber_import_batches_createdAt_idx" ON "subscriber_import_batches"("createdAt");
CREATE INDEX IF NOT EXISTS "subscriber_import_batches_fileHash_idx" ON "subscriber_import_batches"("fileHash");

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'newsletter.import_contacts', 'Newsletter', 'newsletter', 'import_contacts', 'Import newsletter subscribers from CSV files (preview, confirm, retry). Creates contacts WITHOUT marketing consent and updates name/phone only; never changes consent. Also needs newsletter.manage_contacts. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'newsletter.export_contacts', 'Newsletter', 'newsletter', 'export_contacts', 'Export newsletter subscribers (all, selected or filtered) to CSV, including consent status and evidence notes. Contains personal data. Also needs newsletter.manage_contacts. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" IN ('newsletter.import_contacts', 'newsletter.export_contacts')
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
