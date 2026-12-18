-- New, isolated table for admin-facing reminders/notifications (currently
-- campaign/flash-sale start-date reminders). No existing table is touched.
CREATE TABLE "admin_notifications" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "relatedId" TEXT,
    "relatedType" TEXT,
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_notifications_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "admin_notifications_isRead_idx" ON "admin_notifications"("isRead");
CREATE INDEX "admin_notifications_createdAt_idx" ON "admin_notifications"("createdAt");
