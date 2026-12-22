// bikubuy RBAC FOUNDATION PHASE — canonical permission catalog.
//
// This is NOT an enum used for authorization checks (guards/services always
// check a plain string key against the database — see PermissionsGuard and
// PermissionsService). It exists only as:
//   1. the default set of RbacPermission rows the seed script creates, and
//   2. the grouping/description metadata the admin permission-picker UI
//      (RoleFormModal) reads to render "module → checkboxes" instead of a
//      flat list (section 10).
// The admin can still create additional permission rows later through
// RolesController's permission-management endpoints — this catalog is a
// starting point, not a ceiling.
//
// Only modules that already exist in bikubuy today are covered, per section 22
// ("do not invent permissions for modules that do not exist yet").

export interface PermissionCatalogEntry {
  key: string;
  module: string;
  resource: string;
  action: string;
  description: string;
}

export const PERMISSION_CATALOG: PermissionCatalogEntry[] = [
  // --- Orders ---------------------------------------------------------
  { key: 'orders.view', module: 'Orders', resource: 'orders', action: 'view', description: 'View orders and their details' },
  { key: 'orders.create', module: 'Orders', resource: 'orders', action: 'create', description: 'Manually create an order' },
  { key: 'orders.update', module: 'Orders', resource: 'orders', action: 'update', description: 'Edit order details' },
  { key: 'orders.cancel', module: 'Orders', resource: 'orders', action: 'cancel', description: 'Cancel an order' },
  { key: 'orders.delete', module: 'Orders', resource: 'orders', action: 'delete', description: 'Delete (soft-delete) a cancelled order; history and stock ledger are kept and it can be restored. Separate from orders.cancel. Sensitive: not granted to Staff by default' },
  { key: 'orders.restore', module: 'Orders', resource: 'orders', action: 'restore', description: 'Restore a soft-deleted order (it comes back as CANCELLED; stock is never touched). Sensitive: not granted to Staff by default' },
  { key: 'orders.edit_pricing', module: 'Orders', resource: 'orders', action: 'edit_pricing', description: 'Override item unit prices, discount and delivery charge when editing an order. Sensitive: not granted to Staff by default' },
  { key: 'orders.bulk_update', module: 'Orders', resource: 'orders', action: 'bulk_update', description: 'Run bulk actions on many orders at once (e.g. bulk status change). Each order still needs the permission for its own action. Not granted to Staff by default' },
  { key: 'orders.offload', module: 'Orders', resource: 'orders', action: 'offload', description: 'Export, offload and download order packages, verify them, and change offloading settings. Packages contain customer data. Sensitive: not granted to Staff by default' },
  { key: 'orders.offload_restore', module: 'Orders', resource: 'orders', action: 'offload_restore', description: 'Restore offloaded orders from a package (full or per order). Sensitive: not granted to Staff by default' },
  { key: 'orders.csv_archive', module: 'Orders', resource: 'orders', action: 'csv_archive', description: 'Generate, list and download order CSV archives (export only; nothing is deleted or changed). Archives contain customer data. Sensitive: not granted to Staff by default' },
  { key: 'system.db_backup', module: 'System', resource: 'system', action: 'db_backup', description: 'Start, list and download full PostgreSQL database backups. A backup contains ALL data (customers, orders, accounts). Highest sensitivity: Super Admin access or explicit assignment to a trusted admin role; not granted to default Admin or Staff roles' },
  { key: 'system.db_restore_rehearsal', module: 'System', resource: 'system', action: 'db_restore_rehearsal', description: 'Run a restore rehearsal: restore a database backup into a disposable scratch database, validate recovery evidence and clean up that scratch database. The backup contains ALL data (customers, orders, accounts). Restore execution alone does not validate recovery readiness. Highest sensitivity: Super Admin access or explicit assignment to a trusted admin role; not granted to default Admin or Staff roles' },
  { key: 'orders.audit', module: 'Orders', resource: 'orders', action: 'audit', description: 'View the full order audit trail: old/new values of every change and the cross-order audit search (works for deleted and offloaded orders too). Sensitive: not granted to Staff or Admin by default' },
  { key: 'orders.print', module: 'Orders', resource: 'orders', action: 'print', description: 'Print order documents: invoices, picking checklists and shipping labels (single or bulk). Every print is logged' },
  // --- All Orders PDF export (12CD) -------------------------------------
  { key: 'orders.export', module: 'Orders', resource: 'orders', action: 'export', description: 'Export orders from All Orders as a PDF report (selected orders or everything matching the filters; preview, download, print). Reports contain customer data and every export is recorded in the audit log. Also needs orders.view. Not granted to Staff by default' },
  { key: 'orders.export_internal', module: 'Orders', resource: 'orders', action: 'export_internal', description: 'Include internal fields in an order PDF export: item cost price and margin, who created the order, how it was created, approximate order origin and the source link. Also needs orders.export. Sensitive: not granted to Staff or Admin by default' },
  // --- Invoices (12C-A-F3) -----------------------------------------------
  { key: 'invoices.view', module: 'Invoices', resource: 'invoices', action: 'view', description: 'View the invoice list, eligible orders and invoice previews' },
  { key: 'invoices.manage', module: 'Invoices', resource: 'invoices', action: 'manage', description: 'Issue invoices (single or bulk) and edit the non-financial invoice fields. An issued invoice\'s snapshot, number and totals are never rewritten. Not granted to Staff by default' },
  { key: 'invoices.export', module: 'Invoices', resource: 'invoices', action: 'export', description: 'Download invoice PDFs. Invoices contain customer data. Every admin download is recorded in the audit log' },
  { key: 'invoices.print', module: 'Invoices', resource: 'invoices', action: 'print', description: 'Print invoices in bulk from Orders (also needs orders.print). Printing an order that has no invoice yet also needs invoices.manage' },
  { key: 'invoices.send', module: 'Invoices', resource: 'invoices', action: 'send', description: 'Email invoices to customers, single or in bulk, and retry failed sends (also needs orders.view or invoices.view). Sending a missing invoice also needs invoices.manage. Every send is recorded in the delivery history and the audit log. Not granted to Staff by default' },
  { key: 'invoices.delete', module: 'Invoices', resource: 'invoices', action: 'delete', description: 'Attempt to delete an invoice. Issued invoices are permanent records and are always refused (409); the attempt is audited. Sensitive: not granted to Staff by default' },
  { key: 'orders.import', module: 'Orders', resource: 'orders', action: 'import', description: 'Import third-party orders from CSV files (preview, confirm, retry). Imported orders never move stock or payments. Not granted to Staff by default' },
  { key: 'orders.process', module: 'Orders', resource: 'orders', action: 'process', description: 'Move an order forward through its normal lifecycle (e.g. Confirmed → Processing → Shipped)' },
  { key: 'orders.ship', module: 'Orders', resource: 'orders', action: 'ship', description: 'Mark an order as shipped' },
  { key: 'orders.deliver', module: 'Orders', resource: 'orders', action: 'deliver', description: 'Mark an order as delivered/completed' },
  { key: 'orders.return', module: 'Orders', resource: 'orders', action: 'return', description: 'Process a return' },
  { key: 'orders.refund', module: 'Orders', resource: 'orders', action: 'refund', description: 'Process a refund' },
  {
    key: 'orders.force_process',
    module: 'Orders',
    resource: 'orders',
    action: 'force_process',
    // See section 7 — this is the one enforcement this foundation phase
    // actually wires up end-to-end (OrdersService.updateStatus()).
    description:
      'Manually move an order from a stock-restored terminal state (Cancelled, Failed Delivery, Returned, Refunded, Delivered) back to Processing. Sensitive: this re-deducts inventory. Ordinary staff should not have this permission.',
  },

  // --- Accounting (Phase 3) ------------------------------------------------
  { key: 'accounting.view', module: 'Accounting', resource: 'accounting', action: 'view', description: 'View accounting reports: sales, collections, transactions, expenses, cash/bank movement' },
  { key: 'accounting.export', module: 'Accounting', resource: 'accounting', action: 'export', description: 'Download accounting data as CSV' },
  { key: 'accounting.expenses.create', module: 'Accounting', resource: 'accounting', action: 'expenses.create', description: 'Record an expense' },
  { key: 'accounting.expenses.update', module: 'Accounting', resource: 'accounting', action: 'expenses.update', description: 'Edit an active expense (every edit is audited and needs a reason)' },
  { key: 'accounting.expenses.void', module: 'Accounting', resource: 'accounting', action: 'expenses.void', description: 'Void an expense (kept for audit, excluded from totals). Sensitive' },
  { key: 'payments.record', module: 'Accounting', resource: 'payments', action: 'record', description: 'Record a payment received against an order' },
  { key: 'payments.refund', module: 'Accounting', resource: 'payments', action: 'refund', description: 'Record a refund (money returned to a customer). Sensitive' },

  // --- Abandoned-cart recovery (Phase 10A) -------------------------------
  { key: 'abandoned_carts.view', module: 'Abandoned Carts', resource: 'abandoned_carts', action: 'view', description: 'View the abandoned-cart recovery dashboard, carts, customer contact details and e-mail history' },
  { key: 'abandoned_carts.manage', module: 'Abandoned Carts', resource: 'abandoned_carts', action: 'manage', description: 'Change recovery settings, disable recovery for a cart and retry a failed recovery e-mail. Not granted to Staff by default' },
  { key: 'abandoned_carts.send_recovery', module: 'Abandoned Carts', resource: 'abandoned_carts', action: 'send_recovery', description: 'Manually send a recovery e-mail to a customer. Sensitive: contacts a customer. Not granted to Staff by default' },

  // --- Incomplete checkout recovery (Phase 10B) --------------------------
  { key: 'incomplete_checkouts.view', module: 'Incomplete Checkouts', resource: 'incomplete_checkouts', action: 'view', description: 'View the incomplete-checkout recovery dashboard, attempts (contact details are masked) and e-mail history' },
  { key: 'incomplete_checkouts.manage', module: 'Incomplete Checkouts', resource: 'incomplete_checkouts', action: 'manage', description: 'Change incomplete-checkout recovery settings, disable recovery for an attempt and retry a failed recovery e-mail. Not granted to Staff by default' },
  { key: 'incomplete_checkouts.send_recovery', module: 'Incomplete Checkouts', resource: 'incomplete_checkouts', action: 'send_recovery', description: 'Manually send an incomplete-checkout recovery e-mail to a customer. Sensitive: contacts a customer. Not granted to Staff by default' },

  // --- Inventory --------------------------------------------------------
  { key: 'inventory.view', module: 'Inventory', resource: 'inventory', action: 'view', description: 'View stock levels and history' },
  { key: 'inventory.update', module: 'Inventory', resource: 'inventory', action: 'update', description: 'Update stock quantities' },
  { key: 'inventory.adjust', module: 'Inventory', resource: 'inventory', action: 'adjust', description: 'Make manual stock adjustments' },
  { key: 'inventory.transfer', module: 'Inventory', resource: 'inventory', action: 'transfer', description: 'Transfer stock between locations' },
  { key: 'inventory.damage', module: 'Inventory', resource: 'inventory', action: 'damage', description: 'Record damaged stock' },
  { key: 'inventory.loss', module: 'Inventory', resource: 'inventory', action: 'loss', description: 'Record lost stock' },

  // --- Products -----------------------------------------------------
  { key: 'products.view', module: 'Products', resource: 'products', action: 'view', description: 'View products' },
  { key: 'products.create', module: 'Products', resource: 'products', action: 'create', description: 'Create new products' },
  { key: 'products.update', module: 'Products', resource: 'products', action: 'update', description: 'Edit existing products' },
  { key: 'products.delete', module: 'Products', resource: 'products', action: 'delete', description: 'Delete products' },
  { key: 'products.publish', module: 'Products', resource: 'products', action: 'publish', description: 'Publish/unpublish (activate/deactivate) a product' },
  { key: 'products.manage_flags', module: 'Products', resource: 'products', action: 'manage_flags', description: 'Manage feature flags (e.g. Featured, New Arrival)' },
  { key: 'products.manage_price', module: 'Products', resource: 'products', action: 'manage_price', description: 'Edit product/variation pricing' },
  { key: 'products.manage_stock', module: 'Products', resource: 'products', action: 'manage_stock', description: 'Edit product-level stock settings' },
  { key: 'products.manage_best_selling', module: 'Products', resource: 'products', action: 'manage_best_selling', description: 'Manually curate which products are marked Best Selling' },
  { key: 'products.import', module: 'Products', resource: 'products', action: 'import', description: 'Bulk import products from CSV files (preview, confirm, retry). Can create and update products by SKU. Not granted to Staff by default' },
  { key: 'products.export', module: 'Products', resource: 'products', action: 'export', description: 'Export products (all, selected or filtered) to CSV, including variations and pricing. Cost price is only included for users who can manage prices. Not granted to Staff by default' },

  // --- Categories -----------------------------------------------------
  { key: 'categories.view', module: 'Categories', resource: 'categories', action: 'view', description: 'View categories' },
  { key: 'categories.create', module: 'Categories', resource: 'categories', action: 'create', description: 'Create categories' },
  { key: 'categories.update', module: 'Categories', resource: 'categories', action: 'update', description: 'Edit categories, including reparenting them' },
  { key: 'categories.delete', module: 'Categories', resource: 'categories', action: 'delete', description: 'Delete categories' },

  // --- Brands -----------------------------------------------------------
  { key: 'brands.view', module: 'Brands', resource: 'brands', action: 'view', description: 'View brands' },
  { key: 'brands.create', module: 'Brands', resource: 'brands', action: 'create', description: 'Create brands' },
  { key: 'brands.update', module: 'Brands', resource: 'brands', action: 'update', description: 'Edit brands' },

  // --- Stores (Shops/Branches — see the Store model's own comment in
  // schema.prisma; this is not a warehouse/inventory-location permission) --
  { key: 'stores.view', module: 'Stores', resource: 'stores', action: 'view', description: 'View shops/branches' },
  { key: 'stores.create', module: 'Stores', resource: 'stores', action: 'create', description: 'Create shops/branches' },
  { key: 'stores.update', module: 'Stores', resource: 'stores', action: 'update', description: 'Edit shops/branches' },

  // --- Media Center (Cloudinary asset management) -----------------------
  { key: 'media.view', module: 'Media', resource: 'media', action: 'view', description: 'Browse and search Cloudinary media assets' },
  { key: 'media.upload', module: 'Media', resource: 'media', action: 'upload', description: 'Upload media assets to Cloudinary' },
  { key: 'media.update', module: 'Media', resource: 'media', action: 'update', description: 'Replace a media asset or register an existing Cloudinary asset' },
  { key: 'media.delete', module: 'Media', resource: 'media', action: 'delete', description: 'Delete media assets that are not in use' },
  { key: 'media.force_delete', module: 'Media', resource: 'media', action: 'force_delete', description: 'Delete a media asset even though it is still referenced elsewhere (sensitive)' },

  // --- Reviews (Prompt 5–6) --------------------------------------------
  { key: 'reviews.view', module: 'Reviews', resource: 'reviews', action: 'view', description: 'View customer product reviews' },
  { key: 'reviews.moderate', module: 'Reviews', resource: 'reviews', action: 'moderate', description: 'Hide, show or delete customer reviews' },

  // --- Customer questions (product / category Q&A) ---------------------
  { key: 'questions.view', module: 'Questions', resource: 'questions', action: 'view', description: 'View customer questions on products and categories' },
  { key: 'questions.manage', module: 'Questions', resource: 'questions', action: 'manage', description: 'Answer, approve, hide or delete customer questions' },

  // --- Campaigns / Flash Sale -----------------------------------------
  { key: 'campaigns.view', module: 'Campaigns', resource: 'campaigns', action: 'view', description: 'View campaigns and flash sales' },
  { key: 'campaigns.create', module: 'Campaigns', resource: 'campaigns', action: 'create', description: 'Create campaigns/flash sales' },
  { key: 'campaigns.update', module: 'Campaigns', resource: 'campaigns', action: 'update', description: 'Edit campaigns/flash sales' },
  { key: 'campaigns.delete', module: 'Campaigns', resource: 'campaigns', action: 'delete', description: 'Delete campaigns/flash sales' },
  { key: 'campaigns.publish', module: 'Campaigns', resource: 'campaigns', action: 'publish', description: 'Activate/deactivate a campaign or flash sale' },

  // --- Notifications ----------------------------------------------------
  { key: 'notifications.view', module: 'Notifications', resource: 'notifications', action: 'view', description: 'View admin notifications' },
  { key: 'notifications.mark_read', module: 'Notifications', resource: 'notifications', action: 'mark_read', description: 'Mark notifications as read' },
  { key: 'notifications.mark_unread', module: 'Notifications', resource: 'notifications', action: 'mark_unread', description: 'Mark notifications as unread' },
  { key: 'notifications.delete', module: 'Notifications', resource: 'notifications', action: 'delete', description: 'Delete/archive notifications' },

  // --- Accounts (staff/admin user management) --------------------------
  { key: 'accounts.view', module: 'Accounts', resource: 'accounts', action: 'view', description: 'View staff/admin accounts' },
  { key: 'accounts.create', module: 'Accounts', resource: 'accounts', action: 'create', description: 'Create staff/admin accounts' },
  { key: 'accounts.update', module: 'Accounts', resource: 'accounts', action: 'update', description: 'Edit staff/admin accounts, including assigning roles' },
  { key: 'accounts.delete', module: 'Accounts', resource: 'accounts', action: 'delete', description: 'Deactivate staff/admin accounts' },
  { key: 'accounts.export', module: 'Accounts', resource: 'accounts', action: 'export', description: 'Export account data' },

  // --- Customers ----------------------------------------------------
  { key: 'customers.view', module: 'Customers', resource: 'customers', action: 'view', description: 'View customer accounts' },
  { key: 'customers.update', module: 'Customers', resource: 'customers', action: 'update', description: 'Edit customer accounts' },

  // --- Roles & Permissions (managing RBAC itself) -----------------------
  { key: 'roles.view', module: 'Roles & Permissions', resource: 'roles', action: 'view', description: 'View roles and permissions' },
  { key: 'roles.manage', module: 'Roles & Permissions', resource: 'roles', action: 'manage', description: 'Create, edit, and delete roles; assign permissions; assign roles to users' },

  // --- Dashboard analytics widgets (section 13) --------------------------
  { key: 'traffic.analytics.view', module: 'Dashboard Analytics', resource: 'traffic', action: 'view', description: 'View traffic analytics widgets' },
  { key: 'sales.analytics.view', module: 'Dashboard Analytics', resource: 'sales', action: 'view', description: 'View sales analytics widgets' },
  { key: 'inventory.analytics.view', module: 'Dashboard Analytics', resource: 'inventory_analytics', action: 'view', description: 'View inventory analytics widgets' },
  { key: 'accounts.analytics.view', module: 'Dashboard Analytics', resource: 'accounts_analytics', action: 'view', description: 'View financial/accounts analytics widgets' },
  { key: 'customer.analytics.view', module: 'Dashboard Analytics', resource: 'customer_analytics', action: 'view', description: 'View customer analytics widgets' },
  // --- Newsletter (Newsletter V1 / granular RBAC) -----------------------
  { key: 'newsletter.view', module: 'Newsletter', resource: 'newsletter', action: 'view', description: 'View newsletter campaigns, recipient status and provider readiness' },
  { key: 'newsletter.manage_contacts', module: 'Newsletter', resource: 'newsletter', action: 'manage_contacts', description: 'View, add, edit, delete and import newsletter subscribers/contacts' },
  { key: 'newsletter.manage_manual_recipients', module: 'Newsletter', resource: 'newsletter', action: 'manage_manual_recipients', description: 'Manage manual bulk e-mail recipients' },
  { key: 'newsletter.manage_campaigns', module: 'Newsletter', resource: 'newsletter', action: 'manage_campaigns', description: 'Compose campaigns, preview content and search audiences (does not send)' },
  { key: 'newsletter.send', module: 'Newsletter', resource: 'newsletter', action: 'send', description: 'Queue/dispatch a campaign, pause, resume and retry delivery (sensitive)' },
  { key: 'newsletter.manage_consent', module: 'Newsletter', resource: 'newsletter', action: 'manage_consent', description: 'Record consent, withdraw consent, confirm legacy signups, view suppressions (sensitive)' },
  { key: 'newsletter.view_audit', module: 'Newsletter', resource: 'newsletter', action: 'view_audit', description: 'View newsletter audit history' },
  { key: 'newsletter.manage_providers', module: 'Newsletter', resource: 'newsletter', action: 'manage_providers', description: 'View provider diagnostics and run provider connection tests' },
  { key: 'newsletter.import_contacts', module: 'Newsletter', resource: 'newsletter', action: 'import_contacts', description: 'Import newsletter subscribers from CSV files (preview, confirm, retry). Creates contacts WITHOUT marketing consent and updates name/phone only; never changes consent. Also needs newsletter.manage_contacts. Not granted to Staff by default' },
  { key: 'newsletter.export_contacts', module: 'Newsletter', resource: 'newsletter', action: 'export_contacts', description: 'Export newsletter subscribers (all, selected or filtered) to CSV, including consent status and evidence notes. Contains personal data. Also needs newsletter.manage_contacts. Not granted to Staff by default' },
  { key: 'product_analytics.view', module: 'Product Analytics', resource: 'product_analytics', action: 'view', description: 'View per-product analytics (views, add-to-cart, incomplete orders, orders). Aggregated counts only, no customer data. Not granted to Staff by default' },
  { key: 'visitor_analytics.view', module: 'Visitor Analytics', resource: 'visitor_analytics', action: 'view', description: 'View first-party visitor analytics (sessions, page views, traffic sources, devices, storefront events). Aggregated, contains no e-mail, name, phone or IP address. Not granted to Staff by default' },
  // --- Platform features (V1.1.0 Task 08) ----------------------------------
  { key: 'platform.features.view', module: 'Platform', resource: 'platform_features', action: 'view', description: 'View the module registry, feature flags and their current state. Not granted to Admin or Staff by default' },
  { key: 'platform.features.manage', module: 'Platform', resource: 'platform_features', action: 'manage', description: 'Enable or disable eligible optional modules, change feature flags and navigation visibility. Protected core modules can never be changed. Every change is audited. Highest sensitivity: Super Admin access or explicit assignment to a trusted admin role; not granted to default Admin or Staff roles' },
];

// Default seed role → permission-key mapping. These are DEFAULT records,
// not a fixed architecture — the admin can retune or ignore them entirely
// once seeded (section 22).
export const DEFAULT_ROLE_PERMISSIONS: Record<string, string[] | '*'> = {
  // Super Admin is also `isSystem: true` (see RbacRole.isSystem) and is
  // additionally short-circuited to "all permissions, always" in
  // PermissionsService regardless of this list, so this entry is really
  // just documentation of intent.
  'super-admin': '*',
  admin: PERMISSION_CATALOG.filter((p) => p.key !== 'orders.force_process' && p.key !== 'roles.manage' && p.key !== 'media.force_delete' && p.key !== 'orders.offload' && p.key !== 'orders.offload_restore' && p.key !== 'orders.csv_archive' && p.key !== 'system.db_backup' && p.key !== 'system.db_restore_rehearsal' && p.key !== 'orders.audit' && p.key !== 'orders.export_internal' && p.key !== 'platform.features.view' && p.key !== 'platform.features.manage').map((p) => p.key),
  staff: [
    'orders.view',
    'orders.process',
    'orders.ship',
    'orders.print',
    // 12C-A-F3: what Staff could already do with orders.view / orders.print (no issuing, no delete)
    'invoices.view',
    'invoices.export',
    'invoices.print',
    'inventory.view',
    'products.view',
    'campaigns.view',
    'notifications.view',
    'notifications.mark_read',
    'notifications.mark_unread',
    'customers.view',
    'categories.view',
    'brands.view',
    'stores.view',
    // Staff may browse/upload media; replacing and deleting are not default.
    'media.view',
    'media.upload',
    // Staff may read reviews; hiding/deleting needs reviews.moderate.
    'reviews.view',
    'questions.view',
  ],
};
