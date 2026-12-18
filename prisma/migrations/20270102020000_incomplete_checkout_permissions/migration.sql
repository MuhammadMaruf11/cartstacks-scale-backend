-- INCOMPLETE CHECKOUT RECOVERY PERMISSIONS (Phase 10B)
--
-- Adds incomplete_checkouts.view / .manage / .send_recovery so a Super Admin can grant or revoke them per role from the
-- Roles screen. Additive and idempotent (ON CONFLICT DO NOTHING); no existing row is modified or removed.
--
--   super-admin : all (also implicit: system roles resolve to every active permission)
--   admin       : all (same as the Phase 10A abandoned_carts.* keys)
--   staff       : NONE. Staff must be granted these explicitly by a Super Admin.
-- Custom roles created by an admin are NOT touched; grant the keys from the Roles screen.
-- Permission caches are per-user with a 5 minute TTL: logged-in admins may need to wait or re-login.
-- Must come after 20270102010000_incomplete_checkout_recovery (ordering only: it has no table dependency).

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'incomplete_checkouts.view',          'Incomplete Checkouts', 'incomplete_checkouts', 'view',          'View the incomplete-checkout recovery dashboard, attempts (contact details are masked) and e-mail history', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'incomplete_checkouts.manage',        'Incomplete Checkouts', 'incomplete_checkouts', 'manage',        'Change incomplete-checkout recovery settings, disable recovery for an attempt and retry a failed recovery e-mail. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'incomplete_checkouts.send_recovery', 'Incomplete Checkouts', 'incomplete_checkouts', 'send_recovery', 'Manually send an incomplete-checkout recovery e-mail to a customer. Sensitive: contacts a customer. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" LIKE 'incomplete_checkouts.%'
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
