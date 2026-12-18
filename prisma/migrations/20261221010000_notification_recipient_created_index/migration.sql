-- Cross-instance live delivery polls new recipient rows per connected admin (see NotificationsService).
CREATE INDEX "notification_recipients_userId_createdAt_idx" ON "notification_recipients"("userId", "createdAt");
