-- PHASE 11EI: permission row for the full order audit trail (old/new values + cross-order search).
-- Idempotent. No role assignment is changed: Super Admin sees it automatically (wildcard); no other role, including the
-- default Admin and every custom role, gains it. Basic history keeps requiring only orders.view, as before.
INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'orders.audit', 'Orders', 'orders', 'audit', 'View the full order audit trail: old/new values of every change and the cross-order audit search (works for deleted and offloaded orders too). Sensitive: not granted to Staff or Admin by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
