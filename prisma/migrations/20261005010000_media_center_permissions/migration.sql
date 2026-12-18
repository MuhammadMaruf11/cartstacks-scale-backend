-- MEDIA CENTER PERMISSIONS (Prompt 3.1)
--
-- Adds granular RBAC permissions for the Cloudinary-backed Media Center and
-- assigns them to the default roles, so an already-seeded demo/live database
-- picks them up WITHOUT a reseed. Idempotent: safe to re-run; existing
-- permission rows and role assignments are never modified or duplicated.
--
-- Defaults (mirrors permission-catalog.ts / seed.ts):
--   super-admin : all five keys
--   admin       : view, upload, update, delete   (NOT force_delete)
--   staff       : view, upload
-- Roles that were renamed/created by an admin are not touched; grant the keys
-- to them from the Roles screen. (`prisma db seed` does the same thing.)
-- Permission caches are per-user with a short TTL, so already-logged-in users
-- may need to re-login (or wait for the cache to expire) to see the change.

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'media.view',         'Media', 'media', 'view',         'Browse and search Cloudinary media assets', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'media.upload',       'Media', 'media', 'upload',       'Upload media assets to Cloudinary', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'media.update',       'Media', 'media', 'update',       'Replace a media asset or register an existing Cloudinary asset', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'media.delete',       'Media', 'media', 'delete',       'Delete media assets that are not in use', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'media.force_delete', 'Media', 'media', 'force_delete', 'Delete a media asset even though it is still referenced elsewhere (sensitive)', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" LIKE 'media.%'
WHERE (r."slug" = 'super-admin')
   OR (r."slug" = 'admin' AND p."key" IN ('media.view', 'media.upload', 'media.update', 'media.delete'))
   OR (r."slug" = 'staff'  AND p."key" IN ('media.view', 'media.upload'))
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
