-- bikubuy RBAC FOUNDATION PHASE
-- Purely additive: no existing table, column, or enum is altered or dropped.
-- The legacy `Role` enum and `users.role` column are untouched — see the
-- comment on the User model in schema.prisma for why.

-- Database-driven roles (replaces the *intent* of the fixed Role enum for
-- admin/staff authorization going forward; the enum itself is deprecated in
-- place, not deleted, until a later phase confirms it's safe to remove).
CREATE TABLE "rbac_roles" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rbac_roles_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "rbac_roles_name_key" ON "rbac_roles"("name");
CREATE UNIQUE INDEX "rbac_roles_slug_key" ON "rbac_roles"("slug");

-- Database-driven permissions (no enum listing every permission — new rows
-- only).
CREATE TABLE "rbac_permissions" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "module" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "description" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rbac_permissions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "rbac_permissions_key_key" ON "rbac_permissions"("key");
CREATE INDEX "rbac_permissions_module_idx" ON "rbac_permissions"("module");

CREATE TABLE "rbac_role_permissions" (
    "id" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "permissionId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rbac_role_permissions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "rbac_role_permissions_roleId_permissionId_key" ON "rbac_role_permissions"("roleId", "permissionId");
CREATE INDEX "rbac_role_permissions_permissionId_idx" ON "rbac_role_permissions"("permissionId");
ALTER TABLE "rbac_role_permissions" ADD CONSTRAINT "rbac_role_permissions_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "rbac_roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "rbac_role_permissions" ADD CONSTRAINT "rbac_role_permissions_permissionId_fkey" FOREIGN KEY ("permissionId") REFERENCES "rbac_permissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Join table (not a direct users.roleId column) so multiple simultaneous
-- roles per user are already supported by the schema — see the model
-- comment in schema.prisma.
CREATE TABLE "rbac_user_roles" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rbac_user_roles_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "rbac_user_roles_userId_roleId_key" ON "rbac_user_roles"("userId", "roleId");
CREATE INDEX "rbac_user_roles_roleId_idx" ON "rbac_user_roles"("roleId");
ALTER TABLE "rbac_user_roles" ADD CONSTRAINT "rbac_user_roles_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "rbac_user_roles" ADD CONSTRAINT "rbac_user_roles_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "rbac_roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Foundation-phase audit log (section 23) — minimal, RBAC-focused for now.
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL,
    "actorId" TEXT,
    "action" TEXT NOT NULL,
    "module" TEXT NOT NULL,
    "entityId" TEXT,
    "before" JSONB,
    "after" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "audit_logs_module_idx" ON "audit_logs"("module");
CREATE INDEX "audit_logs_actorId_idx" ON "audit_logs"("actorId");
CREATE INDEX "audit_logs_createdAt_idx" ON "audit_logs"("createdAt");
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Per-recipient notification read state (section 16) — the shared
-- "admin_notifications" table and its legacy "isRead" column are left in
-- place untouched (see the column comment in schema.prisma); this table is
-- what every notifications service/controller method actually reads and
-- writes from now on.
CREATE TABLE "notification_recipients" (
    "id" TEXT NOT NULL,
    "notificationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_recipients_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "notification_recipients_notificationId_userId_key" ON "notification_recipients"("notificationId", "userId");
CREATE INDEX "notification_recipients_userId_isRead_idx" ON "notification_recipients"("userId", "isRead");
ALTER TABLE "notification_recipients" ADD CONSTRAINT "notification_recipients_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "admin_notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "notification_recipients" ADD CONSTRAINT "notification_recipients_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
