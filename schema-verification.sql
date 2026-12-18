-- Section 0: Confirm the active database target.
SELECT current_database() AS connected_database,
       current_database() = 'bikubuy_migration_rehearsal_20261211' AS is_rehearsal_database;

-- Section 1: Report missing/unexpected public tables and column-count differences.
WITH expected (table_name, expected_column_count) AS (
  VALUES
    ('users', 15),
    ('refresh_tokens', 6),
    ('password_reset_tokens', 6),
    ('rbac_roles', 8),
    ('rbac_permissions', 9),
    ('rbac_role_permissions', 4),
    ('rbac_user_roles', 4),
    ('audit_logs', 8),
    ('categories', 13),
    ('attribute_categories', 7),
    ('attributes', 15),
    ('attribute_options', 10),
    ('product_attributes', 5),
    ('product_attribute_values', 6),
    ('product_variation_attribute_values', 6),
    ('size_charts', 7),
    ('products', 27),
    ('brands', 13),
    ('stores', 19),
    ('store_categories', 4),
    ('store_brands', 4),
    ('product_stores', 4),
    ('product_variations', 14),
    ('inventory', 5),
    ('stock_ledgers', 9),
    ('purchases', 7),
    ('purchase_items', 6),
    ('carts', 5),
    ('cart_items', 6),
    ('abandoned_cart_recoveries', 22),
    ('abandoned_cart_emails', 21),
    ('incomplete_checkouts', 31),
    ('incomplete_checkout_emails', 21),
    ('incomplete_checkout_events', 5),
    ('coupons', 15),
    ('flash_sales', 8),
    ('flash_sale_product_positions', 3),
    ('campaigns', 8),
    ('campaign_products', 6),
    ('delivery_charges', 16),
    ('delivery_charge_rules', 10),
    ('order_platforms', 8),
    ('orders', 64),
    ('order_items', 17),
    ('invoices', 6),
    ('order_print_logs', 7),
    ('invoice_deliveries', 21),
    ('payments', 13),
    ('media', 15),
    ('site_settings', 4),
    ('banners', 7),
    ('category_banners', 4),
    ('popup_modals', 8),
    ('admin_notifications', 9),
    ('notification_recipients', 6),
    ('policies', 3),
    ('contact_addresses', 6),
    ('contact_form_fields', 6),
    ('contact_messages', 5),
    ('queries', 5),
    ('subscribers', 23),
    ('marketing_suppressions', 11),
    ('newsletter_campaigns', 14),
    ('newsletter_recipients', 21),
    ('newsletter_recipient_events', 12),
    ('newsletter_manual_recipients', 14),
    ('page_view_events', 6),
    ('product_analytics_events', 7),
    ('analytics_visitors', 5),
    ('analytics_sessions', 27),
    ('analytics_page_views', 10),
    ('analytics_events', 7),
    ('daily_sales_rollups', 4),
    ('reviews', 11),
    ('wishlist_items', 4),
    ('expenses', 16),
    ('questions', 14),
    ('review_images', 9),
    ('order_number_counters', 3),
    ('backup_records', 11),
    ('order_number_sequences', 9),
    ('background_jobs', 16),
    ('rate_limit_counters', 4),
    ('job_completions', 2),
    ('google_identities', 5),
    ('order_import_batches', 19),
    ('order_import_rows', 13),
    ('subscriber_import_batches', 21),
    ('product_import_batches', 21),
    ('product_import_rows', 15),
    ('order_events', 15),
    ('order_bulk_batches', 26),
    ('order_bulk_rows', 5),
    ('order_bulk_orders', 17),
    ('order_offload_packages', 19),
    ('order_offload_entries', 15),
    ('order_offload_runs', 13),
    ('_FlashSaleProducts', 2),
    ('_prisma_migrations', 8)
),
actual AS (
  SELECT table_name, count(*)::integer AS actual_column_count
  FROM information_schema.columns
  WHERE table_schema = 'public'
  GROUP BY table_name
)
SELECT COALESCE(e.table_name, a.table_name) AS table_name,
       e.expected_column_count,
       a.actual_column_count,
       CASE
         WHEN e.table_name IS NULL THEN 'UNEXPECTED_TABLE'
         WHEN a.table_name IS NULL THEN 'MISSING_TABLE'
         WHEN e.expected_column_count <> a.actual_column_count THEN 'COLUMN_COUNT_DIFFERENT'
       END AS finding
FROM expected e
FULL OUTER JOIN actual a USING (table_name)
WHERE e.table_name IS NULL
   OR a.table_name IS NULL
   OR e.expected_column_count <> a.actual_column_count
ORDER BY table_name;

-- Section 2: Full public column inventory for comparison with schema.prisma and migrations.
SELECT table_name,
       column_name,
       ordinal_position,
       data_type,
       udt_name,
       is_nullable,
       column_default,
       character_maximum_length,
       numeric_precision,
       numeric_scale,
       datetime_precision
FROM information_schema.columns
WHERE table_schema = 'public'
ORDER BY table_name, ordinal_position;

-- Section 3: Report missing, extra, or different PostgreSQL enum definitions/values.
WITH expected (enum_name, labels) AS (
  VALUES
    ('Role', ARRAY['SUPER_ADMIN','ADMIN','STAFF','CUSTOMER']::text[]),
    ('AttributeInputType', ARRAY['SHORT_TEXT','LONG_TEXT','NUMBER','DECIMAL','SELECT','MULTI_SELECT','RADIO','CHECKBOX','DATE','COLOR','SWATCH','RANGE','MEASUREMENT','FILE']::text[]),
    ('AttributeUsage', ARRAY['VARIATION','SPECIFICATION']::text[]),
    ('OrderStatus', ARRAY['PENDING','CONFIRMED','PROCESSING','READY_TO_SHIP','SHIPPED','COMPLETED','CANCELLED','RETURNED','REFUNDED','FAILED_DELIVERY']::text[]),
    ('PaymentStatus', ARRAY['UNPAID','PAID','PARTIALLY_PAID','REFUNDED','FAILED']::text[]),
    ('StockMovementType', ARRAY['IN','OUT','ADJUSTMENT','RETURN']::text[]),
    ('DiscountType', ARRAY['PERCENTAGE','FLAT','NONE']::text[]),
    ('AbandonedCartStatus', ARRAY['ABANDONED','RECOVERED','DISABLED','CLOSED']::text[]),
    ('RecoveryEmailStatus', ARRAY['PENDING','SENDING','SENT','FAILED','CANCELLED']::text[]),
    ('IncompleteCheckoutStatus', ARRAY['ACTIVE','COMPLETED','EXPIRED','CLOSED','DISABLED']::text[]),
    ('IncompleteCheckoutStage', ARRAY['STARTED','CONTACT','SHIPPING','PAYMENT','PLACING']::text[]),
    ('CouponDiscountScope', ARRAY['PRODUCT','DELIVERY']::text[]),
    ('OrderNumberSource', ARRAY['GENERATED','EXTERNAL']::text[]),
    ('OrderSource', ARRAY['BIKUBUY','FACEBOOK','INSTAGRAM','WHATSAPP','TIKTOK','WEBSITE','OTHER']::text[]),
    ('OrderPlatformType', ARRAY['OWN_STORE','MARKETPLACE','SOCIAL','OTHER']::text[]),
    ('OrderCreationChannel', ARRAY['WEBSITE','ADMIN','CSV_IMPORT','THIRD_PARTY']::text[]),
    ('MarketingConsentStatus', ARRAY['NONE','OPTED_IN','WITHDRAWN']::text[]),
    ('SuppressionReason', ARRAY['UNSUBSCRIBED','ADMIN_BLOCK']::text[]),
    ('ContactChannelStatus', ARRAY['NONE','PENDING','SENT','FAILED']::text[]),
    ('NewsletterChannel', ARRAY['EMAIL','WHATSAPP','SMS']::text[]),
    ('NewsletterCampaignStatus', ARRAY['PENDING','PROCESSING','COMPLETED','COMPLETED_WITH_ERRORS','PAUSED']::text[]),
    ('NewsletterRecipientStatus', ARRAY['PENDING','SENDING','SENT','FAILED','SKIPPED','SUPPRESSED']::text[]),
    ('ProductEventType', ARRAY['VIEW','CLICK','ADD_TO_CART']::text[]),
    ('ExpenseStatus', ARRAY['ACTIVE','VOIDED']::text[]),
    ('QuestionStatus', ARRAY['PENDING','APPROVED','HIDDEN']::text[]),
    ('QuestionSource', ARRAY['ADMIN_FAQ','CUSTOMER']::text[]),
    ('ReviewImageStatus', ARRAY['PENDING','APPROVED','REJECTED']::text[]),
    ('FailedDeliveryStatus', ARRAY['PENDING','RECEIVED']::text[]),
    ('BackupKind', ARRAY['DAILY','WEEKLY','MANUAL']::text[]),
    ('BackupStatus', ARRAY['RUNNING','SUCCESS','FAILED']::text[]),
    ('OrderImportBatchStatus', ARRAY['PREVIEWED','PROCESSING','COMPLETED','COMPLETED_WITH_ERRORS','CANCELLED']::text[]),
    ('OrderImportRowStatus', ARRAY['VALID','INVALID','DUPLICATE','IMPORTED','FAILED']::text[]),
    ('ProductImportBatchStatus', ARRAY['PREVIEWED','PROCESSING','COMPLETED','COMPLETED_WITH_ERRORS','CANCELLED']::text[]),
    ('ProductImportRowStatus', ARRAY['VALID','INVALID','PROCESSING','CREATED','UPDATED','SKIPPED','FAILED']::text[]),
    ('OrderBulkBatchStatus', ARRAY['PREVIEWED','PROCESSING','COMPLETED','COMPLETED_WITH_ERRORS','CANCELLED']::text[]),
    ('OrderBulkOrderStatus', ARRAY['VALID','INVALID','UNCHANGED','PROCESSING','CREATED','UPDATED','DELETED','PARTIAL','FAILED']::text[]),
    ('OrderOffloadPackageStatus', ARRAY['BUILDING','FAILED','EXPORTED','PARTIALLY_OFFLOADED','OFFLOADED','PARTIALLY_RESTORED','RESTORED']::text[]),
    ('OrderOffloadEntryStatus', ARRAY['PACKAGED','OFFLOADED','RESTORED','SKIPPED']::text[]),
    ('OrderOffloadTrigger', ARRAY['MANUAL','AUTO']::text[]),
    ('OrderOffloadRunKind', ARRAY['EXPORT','OFFLOAD','RESTORE','AUTO']::text[]),
    ('OrderOffloadRunStatus', ARRAY['SUCCESS','PARTIAL','FAILED','NOOP']::text[])
),
actual AS (
  SELECT t.typname AS enum_name,
         array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
  FROM pg_type t
  JOIN pg_namespace n ON n.oid = t.typnamespace
  JOIN pg_enum e ON e.enumtypid = t.oid
  WHERE n.nspname = 'public'
  GROUP BY t.typname
)
SELECT COALESCE(e.enum_name, a.enum_name) AS enum_name,
       e.labels AS expected_labels,
       a.labels AS actual_labels,
       CASE
         WHEN e.enum_name IS NULL THEN 'UNEXPECTED_ENUM'
         WHEN a.enum_name IS NULL THEN 'MISSING_ENUM'
         ELSE 'ENUM_VALUES_DIFFER'
       END AS finding
FROM expected e
FULL OUTER JOIN actual a USING (enum_name)
WHERE e.enum_name IS NULL
   OR a.enum_name IS NULL
   OR e.labels IS DISTINCT FROM a.labels
ORDER BY enum_name;

-- Section 4: Inventory all primary, foreign, unique, check, and exclusion constraints.
SELECT c.conrelid::regclass::text AS table_name,
       c.conname AS constraint_name,
       CASE c.contype
         WHEN 'p' THEN 'PRIMARY KEY'
         WHEN 'f' THEN 'FOREIGN KEY'
         WHEN 'u' THEN 'UNIQUE'
         WHEN 'c' THEN 'CHECK'
         WHEN 'x' THEN 'EXCLUSION'
         ELSE c.contype::text
       END AS constraint_type,
       pg_get_constraintdef(c.oid, true) AS definition
FROM pg_constraint c
JOIN pg_namespace n ON n.oid = c.connamespace
WHERE n.nspname = 'public'
ORDER BY table_name, constraint_type, constraint_name;

-- Check key migration-defined constraints.
WITH expected (table_name, constraint_name, constraint_type) AS (
  VALUES
    ('product_analytics_events', 'product_analytics_events_pkey', 'p'),
    ('product_analytics_events', 'product_analytics_events_productId_fkey', 'f'),
    ('product_analytics_events', 'product_analytics_events_productVariationId_fkey', 'f'),
    ('analytics_visitors', 'analytics_visitors_pkey', 'p'),
    ('analytics_sessions', 'analytics_sessions_pkey', 'p'),
    ('analytics_sessions', 'analytics_sessions_visitorId_fkey', 'f'),
    ('analytics_page_views', 'analytics_page_views_pkey', 'p'),
    ('analytics_page_views', 'analytics_page_views_sessionId_fkey', 'f'),
    ('analytics_events', 'analytics_events_pkey', 'p'),
    ('analytics_events', 'analytics_events_sessionId_fkey', 'f'),
    ('delivery_charges', 'delivery_charges_delivery_days_check', 'c'),
    ('questions', 'questions_at_most_one_target_check', 'c')
)
SELECT e.table_name,
       e.constraint_name,
       e.constraint_type AS expected_type,
       c.contype AS actual_type,
       pg_get_constraintdef(c.oid, true) AS actual_definition,
       CASE WHEN c.oid IS NULL THEN 'MISSING'
            WHEN c.contype <> e.constraint_type THEN 'TYPE_DIFFERENT'
       END AS finding
FROM expected e
LEFT JOIN pg_class r
  ON r.relname = e.table_name
 AND r.relnamespace = 'public'::regnamespace
LEFT JOIN pg_constraint c
  ON c.conrelid = r.oid
 AND c.conname = e.constraint_name
WHERE c.oid IS NULL
   OR c.contype <> e.constraint_type
ORDER BY e.table_name, e.constraint_name;

-- The earlier questions_one_target_check was dropped by a later migration; it should be absent.
SELECT conrelid::regclass::text AS table_name, conname
FROM pg_constraint
WHERE connamespace = 'public'::regnamespace
  AND conname = 'questions_one_target_check';

-- Section 5: Inventory every public index and its definition.
SELECT tablename, indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
ORDER BY tablename, indexname;

-- Check named indexes from product/visitor analytics and later migration sequence.
WITH expected (table_name, index_name, is_unique) AS (
  VALUES
    ('product_analytics_events', 'product_analytics_events_pkey', true),
    ('product_analytics_events', 'product_analytics_events_dedupeKey_key', true),
    ('product_analytics_events', 'product_analytics_events_productId_eventType_createdAt_idx', false),
    ('product_analytics_events', 'product_analytics_events_productVariationId_eventType_createdAt_idx', false),
    ('product_analytics_events', 'product_analytics_events_createdAt_idx', false),
    ('order_items', 'order_items_productId_orderId_idx', false),
    ('analytics_visitors', 'analytics_visitors_pkey', true),
    ('analytics_visitors', 'analytics_visitors_visitorKey_key', true),
    ('analytics_visitors', 'analytics_visitors_lastSeenAt_idx', false),
    ('analytics_sessions', 'analytics_sessions_pkey', true),
    ('analytics_sessions', 'analytics_sessions_sessionKey_key', true),
    ('analytics_sessions', 'analytics_sessions_startedAt_idx', false),
    ('analytics_sessions', 'analytics_sessions_visitorId_startedAt_idx', false),
    ('analytics_sessions', 'analytics_sessions_channel_startedAt_idx', false),
    ('analytics_sessions', 'analytics_sessions_referrerDomain_startedAt_idx', false),
    ('analytics_sessions', 'analytics_sessions_utmCampaign_startedAt_idx', false),
    ('analytics_sessions', 'analytics_sessions_landingPath_startedAt_idx', false),
    ('analytics_sessions', 'analytics_sessions_userId_idx', false),
    ('analytics_page_views', 'analytics_page_views_pkey', true),
    ('analytics_page_views', 'analytics_page_views_sessionId_clientViewId_key', true),
    ('analytics_page_views', 'analytics_page_views_sessionId_sequence_idx', false),
    ('analytics_page_views', 'analytics_page_views_path_viewedAt_idx', false),
    ('analytics_page_views', 'analytics_page_views_viewedAt_idx', false),
    ('analytics_events', 'analytics_events_pkey', true),
    ('analytics_events', 'analytics_events_sessionId_clientEventId_key', true),
    ('analytics_events', 'analytics_events_type_occurredAt_idx', false),
    ('analytics_events', 'analytics_events_sessionId_occurredAt_idx', false),
    ('analytics_events', 'analytics_events_occurredAt_idx', false),
    ('orders', 'orders_failedDeliveryStatus_idx', false),
    ('orders', 'orders_customerPhoneKey_idx', false),
    ('delivery_charges', 'delivery_charges_division_district_idx', false),
    ('questions', 'questions_global_idx', false),
    ('background_jobs', 'background_jobs_dedupeKey_active_key', true),
    ('incomplete_checkouts', 'incomplete_checkouts_customer_active_key', true),
    ('incomplete_checkouts', 'incomplete_checkouts_guest_email_active_key', true),
    ('incomplete_checkouts', 'incomplete_checkouts_guest_phone_active_key', true),
    ('abandoned_cart_emails', 'abandoned_cart_emails_one_blocking_per_recovery', true),
    ('incomplete_checkout_emails', 'incomplete_checkout_emails_one_blocking_per_checkout', true)
),
actual AS (
  SELECT p.tablename AS table_name,
         p.indexname AS index_name,
         i.indisunique AS is_unique
  FROM pg_indexes p
  JOIN pg_class ix ON ix.relname = p.indexname
  JOIN pg_namespace ns ON ns.oid = ix.relnamespace
  JOIN pg_index i ON i.indexrelid = ix.oid
  WHERE p.schemaname = 'public'
    AND ns.nspname = 'public'
)
SELECT e.table_name,
       e.index_name,
       e.is_unique AS expected_unique,
       a.is_unique AS actual_unique,
       CASE WHEN a.index_name IS NULL THEN 'MISSING'
            WHEN a.is_unique IS DISTINCT FROM e.is_unique THEN 'UNIQUENESS_DIFFERENT'
       END AS finding
FROM expected e
LEFT JOIN actual a
  ON a.table_name = e.table_name
 AND a.index_name = e.index_name
WHERE a.index_name IS NULL
   OR a.is_unique IS DISTINCT FROM e.is_unique
ORDER BY e.table_name, e.index_name;

-- Inspect the phone-key function and definition.
SELECT p.oid::regprocedure AS function_signature,
       p.provolatile AS volatility_code,
       p.proparallel AS parallel_code,
       pg_get_functiondef(p.oid) AS definition
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'order_phone_key';

-- Section 6: Migration-created RBAC permission keys versus permissions from application seed data.
WITH expected (permission_key) AS (
  VALUES
    ('media.view'), ('media.upload'), ('media.update'), ('media.delete'), ('media.force_delete'),
    ('reviews.view'), ('reviews.moderate'),
    ('questions.view'), ('questions.manage'),
    ('newsletter.view'), ('newsletter.manage_contacts'), ('newsletter.manage_manual_recipients'),
    ('newsletter.manage_campaigns'), ('newsletter.send'), ('newsletter.manage_consent'),
    ('newsletter.view_audit'), ('newsletter.manage_providers'),
    ('orders.delete'), ('orders.bulk_update'),
    ('abandoned_carts.view'), ('abandoned_carts.manage'), ('abandoned_carts.send_recovery'),
    ('orders.import'),
    ('incomplete_checkouts.view'), ('incomplete_checkouts.manage'), ('incomplete_checkouts.send_recovery'),
    ('products.import'), ('orders.restore'), ('orders.edit_pricing'),
    ('orders.create'), ('orders.update'), ('orders.offload'), ('orders.offload_restore'),
    ('orders.audit'), ('products.export'),
    ('newsletter.import_contacts'), ('newsletter.export_contacts'),
    ('orders.print'),
    ('invoices.view'), ('invoices.manage'), ('invoices.export'), ('invoices.print'), ('invoices.delete'),
    ('orders.export'), ('orders.export_internal'), ('invoices.send'),
    ('product_analytics.view'), ('visitor_analytics.view')
),
actual AS (
  SELECT key AS permission_key
  FROM rbac_permissions
)
SELECT COALESCE(e.permission_key, a.permission_key) AS permission_key,
       CASE WHEN e.permission_key IS NULL THEN 'UNEXPECTED_PERMISSION'
            WHEN a.permission_key IS NULL THEN 'MISSING_MIGRATION_PERMISSION'
       END AS finding
FROM expected e
FULL OUTER JOIN actual a USING (permission_key)
WHERE e.permission_key IS NULL OR a.permission_key IS NULL
ORDER BY permission_key;

-- Roles are application seed data; migrations do not insert these role rows.
SELECT slug
FROM rbac_roles
WHERE slug IN ('super-admin', 'admin', 'staff')
ORDER BY slug;

-- Migration role grants are conditional on seeded roles existing; expect no rows on a migration-only replay.
SELECT r.slug AS role_slug, p.key AS permission_key
FROM rbac_role_permissions rp
JOIN rbac_roles r ON r.id = rp."roleId"
JOIN rbac_permissions p ON p.id = rp."permissionId"
WHERE r.slug IN ('super-admin', 'admin', 'staff')
ORDER BY r.slug, p.key;
