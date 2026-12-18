-- Backup history. Additive.
CREATE TYPE "BackupKind" AS ENUM ('DAILY', 'WEEKLY', 'MANUAL');
CREATE TYPE "BackupStatus" AS ENUM ('RUNNING', 'SUCCESS', 'FAILED');
CREATE TABLE "backup_records" (
    "id" TEXT NOT NULL,
    "kind" "BackupKind" NOT NULL,
    "status" "BackupStatus" NOT NULL DEFAULT 'RUNNING',
    "fileName" TEXT,
    "sizeBytes" BIGINT,
    "sha256" TEXT,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "error" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),
    CONSTRAINT "backup_records_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "backup_records_kind_status_startedAt_idx" ON "backup_records"("kind", "status", "startedAt");
