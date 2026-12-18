-- PHASE 12CD: permissions of the All Orders PDF export. ADDITIVE ONLY: two permission rows and role grants. No table, column,
-- constraint or existing row is modified.
--
--   orders.export           download / preview / print an order PDF report (also needs orders.view; reports contain customer data)
--   orders.export_internal  include INTERNAL fields in the report (item cost price and margin, who created the order, creation
--                           channel, approximate order origin, source link); also needs orders.export
--
-- Defaults, matching the other sensitive order keys:
--   orders.export           <- super-admin and admin only (NOT staff: a bulk PDF of customer names, phones and addresses is a data export;
--                              grant it to a Staff role deliberately in the role editor)
--   orders.export_internal  <- nobody by default. Super Admin resolves every active permission implicitly; any other role has to be
--                              granted it by a Super Admin.
-- Idempotent. Permission caches are per user (5 minute TTL): logged-in admins may need to wait or sign in again.

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'orders.export', 'Orders', 'orders', 'export', 'Export orders from All Orders as a PDF report (selected orders or everything matching the filters; preview, download, print). Reports contain customer data and every export is recorded in the audit log. Also needs orders.view. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'orders.export_internal', 'Orders', 'orders', 'export_internal', 'Include internal fields in an order PDF export: item cost price and margin, who created the order, how it was created, approximate order origin and the source link. Also needs orders.export. Sensitive: not granted to Staff or Admin by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" = 'orders.export'
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
