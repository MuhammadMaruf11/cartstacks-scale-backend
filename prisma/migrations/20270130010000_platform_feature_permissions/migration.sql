-- Ensure platform feature permissions exist in deployed databases.
--
-- The permission catalog is also synchronized by prisma/seed.ts, but production deployments use
-- `prisma migrate deploy` and do not run the seed. Super Admin resolves to every ACTIVE permission
-- row; without these catalog rows the system role cannot receive either permission.
--
-- Additive and idempotent: existing permission rows (including custom descriptions/active state)
-- are preserved. No role-permission or user-role assignment is inserted, updated, or removed.
-- Admin, Staff, and custom roles therefore retain exactly their existing grants.

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'platform.features.view', 'Platform', 'platform_features', 'view', 'View the module registry, feature flags and their current state. Not granted to Admin or Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'platform.features.manage', 'Platform', 'platform_features', 'manage', 'Enable or disable eligible optional modules, change feature flags and navigation visibility. Protected core modules can never be changed. Every change is audited. Highest sensitivity: Super Admin access or explicit assignment to a trusted admin role; not granted to default Admin or Staff roles', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
