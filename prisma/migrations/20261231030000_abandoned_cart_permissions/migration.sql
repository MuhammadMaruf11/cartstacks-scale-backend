-- ABANDONED-CART RECOVERY PERMISSIONS (Phase 10A)
--
-- Adds abandoned_carts.view / .manage / .send_recovery so a Super Admin can grant or revoke them per role from the
-- Roles screen. Additive and idempotent (ON CONFLICT DO NOTHING); no existing row is modified or removed.
--
--   super-admin : all (also implicit: system roles resolve to every active permission)
--   admin       : all
--   staff       : NONE. Staff must be granted these explicitly by a Super Admin.
-- Custom roles created by an admin are NOT touched; grant the keys from the Roles screen.
-- Permission caches are per-user with a 5 minute TTL: logged-in admins may need to wait or re-login.

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'abandoned_carts.view',          'Abandoned Carts', 'abandoned_carts', 'view',          'View the abandoned-cart recovery dashboard, carts, customer contact details and e-mail history', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'abandoned_carts.manage',        'Abandoned Carts', 'abandoned_carts', 'manage',        'Change recovery settings, disable recovery for a cart and retry a failed recovery e-mail. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'abandoned_carts.send_recovery', 'Abandoned Carts', 'abandoned_carts', 'send_recovery', 'Manually send a recovery e-mail to a customer. Sensitive: contacts a customer. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" LIKE 'abandoned_carts.%'
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
