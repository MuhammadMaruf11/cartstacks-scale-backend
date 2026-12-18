-- PHASE 12C-A-F3: dedicated invoice permissions. ADDITIVE ONLY: five permission rows and role grants. No table, column,
-- constraint or existing row is modified, so the unique constraints on invoices (orderId, invoiceNumber) are untouched.
--
-- Invoice routes used to ride on orders.view / orders.update / orders.print / orders.cancel. To keep every role working exactly
-- as before, each new key is granted to the roles that already held the key it replaces:
--   invoices.view    <- roles with orders.view      (list, eligible orders, preview)
--   invoices.export  <- roles with orders.view      (PDF download)
--   invoices.manage  <- roles with orders.update    (issue / bulk generate / edit non-financial fields)
--   invoices.print   <- roles with orders.print     (bulk invoice print)
--   invoices.delete  <- super-admin and admin only  (the route only ever answers 409; the attempt is audited)
-- Super Admin also resolves every active permission implicitly. Idempotent. Permission caches are per user (5 minute TTL):
-- logged-in admins may need to wait or sign in again.

INSERT INTO "rbac_permissions" ("id", "key", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'invoices.view', 'Invoices', 'invoices', 'view', 'View the invoice list, eligible orders and invoice previews', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'invoices.manage', 'Invoices', 'invoices', 'manage', 'Issue invoices (single or bulk) and edit the non-financial invoice fields. An issued invoice''s snapshot, number and totals are never rewritten. Not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'invoices.export', 'Invoices', 'invoices', 'export', 'Download invoice PDFs. Invoices contain customer data. Every admin download is recorded in the audit log', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'invoices.print', 'Invoices', 'invoices', 'print', 'Print invoices in bulk from Orders (also needs orders.print). Printing an order that has no invoice yet also needs invoices.manage', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'invoices.delete', 'Invoices', 'invoices', 'delete', 'Attempt to delete an invoice. Issued invoices are permanent records and are always refused (409); the attempt is audited. Sensitive: not granted to Staff by default', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, rp."roleId", np."id", CURRENT_TIMESTAMP
FROM "rbac_role_permissions" rp
JOIN "rbac_permissions" op ON op."id" = rp."permissionId"
JOIN "rbac_permissions" np ON np."key" = CASE op."key"
    WHEN 'orders.update' THEN 'invoices.manage'
    WHEN 'orders.print' THEN 'invoices.print'
  END
WHERE op."key" IN ('orders.update', 'orders.print')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, rp."roleId", np."id", CURRENT_TIMESTAMP
FROM "rbac_role_permissions" rp
JOIN "rbac_permissions" op ON op."id" = rp."permissionId" AND op."key" = 'orders.view'
JOIN "rbac_permissions" np ON np."key" IN ('invoices.view', 'invoices.export')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

INSERT INTO "rbac_role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT gen_random_uuid()::text, r."id", p."id", CURRENT_TIMESTAMP
FROM "rbac_roles" r
JOIN "rbac_permissions" p ON p."key" = 'invoices.delete'
WHERE r."slug" IN ('super-admin', 'admin')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
