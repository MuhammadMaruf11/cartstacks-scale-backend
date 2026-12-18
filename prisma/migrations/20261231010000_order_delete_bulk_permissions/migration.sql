-- ORDER CRUD PERMISSION CONTROL
--
-- Adds two granular order permissions so a Super Admin can grant or revoke them per role from the Roles screen:
--   orders.delete       delete a cancelled order record (previously piggy-backed on orders.cancel + the ADMIN tier)
--   orders.bulk_update  run bulk order actions (previously open to anyone holding a status permission, incl. Staff)
-- Additive and idempotent (ON CONFLICT DO NOTHING); no existing row is modified or removed.
--
-- Default assignment:
--   super-admin : both (also implicit: system roles resolve to every active permission)
--   admin       : both (keeps what the default Admin role could already do)
--   staff       : NONE. Staff must be granted these explicitly by a Super Admin.
-- Custom roles created by an admin are NOT touched; grant the keys from the Roles screen.
-- Permission caches are per-user with a 5 minute TTL: logged-in admins may need to wait or re-login.

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'orders.delete',      'Orders', 'orders', 'delete',      'Permanently delete a cancelled order record. Separate from orders.cancel. Sensitive: not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'orders.bulk_update', 'Orders', 'orders', 'bulk_update', 'Run bulk actions on many orders at once (e.g. bulk status change). Each order still needs the permission for its own action. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" IN ('orders.delete', 'orders.bulk_update')
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
