-- NEWSLETTER GRANULAR RBAC
--
-- Adds the newsletter.* permissions and assigns them to the default roles so an already-seeded database keeps working
-- WITHOUT a reseed. Additive and idempotent (ON CONFLICT DO NOTHING); no existing row is modified or removed.
-- Newsletter routes previously required only the legacy ADMIN/SUPER_ADMIN account tier; they now ALSO require the
-- permission below, so this assignment is what keeps the default 'admin' RBAC role working.
--
--   super-admin : all keys (also implicit: system roles resolve to every active permission)
--   admin       : all keys
--   staff       : none (the routes also still require the ADMIN/SUPER_ADMIN account tier)
-- Custom roles created by an admin are NOT touched; grant the keys from the Roles screen.
-- Permission caches are per-user with a 5 minute TTL: logged-in admins may need to wait or re-login.

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'newsletter.view',                    'Newsletter', 'newsletter', 'view',                    'View newsletter campaigns, recipient status and provider readiness', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'newsletter.manage_contacts',         'Newsletter', 'newsletter', 'manage_contacts',         'View, add, edit, delete and import newsletter subscribers/contacts', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'newsletter.manage_manual_recipients','Newsletter', 'newsletter', 'manage_manual_recipients','Manage manual bulk e-mail recipients', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'newsletter.manage_campaigns',        'Newsletter', 'newsletter', 'manage_campaigns',        'Compose campaigns, preview content and search audiences (does not send)', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'newsletter.send',                    'Newsletter', 'newsletter', 'send',                    'Queue/dispatch a campaign, pause, resume and retry delivery (sensitive)', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'newsletter.manage_consent',          'Newsletter', 'newsletter', 'manage_consent',          'Record consent, withdraw consent, confirm legacy signups, view suppressions (sensitive)', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'newsletter.view_audit',              'Newsletter', 'newsletter', 'view_audit',              'View newsletter audit history', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'newsletter.manage_providers',        'Newsletter', 'newsletter', 'manage_providers',        'View provider diagnostics and run provider connection tests', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" LIKE 'newsletter.%'
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
