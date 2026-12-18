/**
 * PHASE 09A — what the CSV archive contains, table by table (PURE data; no imports from Nest / Prisma).
 *
 * Header names are the Prisma field names, in schema order, so every column maps one-to-one to the model and the same spelling is
 * used by the application. A test compares these lists with prisma/schema.prisma: a scalar field added to one of these models later
 * fails that test until it is exported or listed as deliberately omitted — columns can never go missing silently.
 *
 * Selected records: the orders chosen by the admin, and ONLY the rows that belong to them (by order id). Reference files hold just
 * the products / variations / platforms those orders point at (a few identifying columns), so an order's links can be followed
 * without exporting unrelated catalogue data. Every non-user record an exported row points at through a foreign key
 * (platform, store, coupon, delivery zone, campaign, inventory row, product variation, product) is exported as a small `ref_*`
 * file with the ORIGINAL ids, restricted to the rows that are actually referenced. User accounts, import-job bookkeeping and
 * the rest of the catalogue are NOT exported; EXCLUDED_REFERENCES below says why, and the manifest and README repeat it.
 */
import type { Column } from './csv-archive.format';

export const CSV_ARCHIVE_FORMAT_VERSION = 1;
export const CSV_ARCHIVE_TYPE = 'bikubuy-order-csv-archive';

const t = (name: string): Column => ({ name, type: 'text' });
const dt = (name: string): Column => ({ name, type: 'datetime' });
const d2 = (name: string): Column => ({ name, type: { decimal: 2 } });
const int = (name: string): Column => ({ name, type: 'int' });
const json = (name: string): Column => ({ name, type: 'json' });

export interface ForeignKey {
  column: string;
  /** `<csv entity>.<column>` when the target is part of this archive, otherwise a description of the table that is NOT exported */
  references: string;
  inArchive: boolean;
}
export interface TableDef {
  entity: string;
  file: string;
  /** Prisma model / database table */
  model: string;
  table: string;
  columns: Column[];
  primaryKey: string;
  foreignKeys: ForeignKey[];
  /** scalar model fields deliberately NOT written, with the reason (reported in the manifest) */
  omitted: { column: string; reason: string }[];
  /** true = a deliberate subset of the model's columns (reference files) rather than every scalar field */
  partial: boolean;
  /** reference files only: which exported columns point at this table (reported in the manifest) */
  referencedBy?: string[];
}

const fk = (column: string, references: string, inArchive: boolean): ForeignKey => ({ column, references, inArchive });

export const ORDERS: TableDef = {
  entity: 'orders', file: 'csv/orders.csv', model: 'Order', table: 'orders', primaryKey: 'id', partial: false, omitted: [],
  columns: [
    t('id'), t('orderNumber'), t('storeId'), t('orderNumberSource'), t('externalOrderNumber'), t('idempotencyKey'), t('status'), t('paymentStatus'),
    t('customerName'), t('customerPhone'), t('customerEmail'), t('shippingAddress'),
    t('originIpMasked'), t('originCountry'), t('originRegion'), t('originCity'), t('originGeoSource'), dt('originGeoAt'),
    t('failedDeliveryStatus'), dt('failedDeliveryUpdatedAt'),
    t('deliveryZoneId'), t('deliveryZoneNameSnapshot'),
    d2('subtotal'), d2('discountAmount'), d2('deliveryCharge'), d2('platformFee'), t('feeKind'), d2('total'),
    t('couponId'), t('createdById'), t('sourcePlatform'), t('sourceName'), t('sourceUrl'), t('customerId'),
    dt('deletedAt'), t('deletedById'), t('deleteReason'), dt('createdAt'), dt('updatedAt'),
    t('importSource'), t('externalOrderId'), t('importBatchId'), t('importRowId'), t('externalPaymentStatus'), t('externalStatus'), dt('importedAt'),
    t('creationChannel'), t('paymentMethodSnapshot'), json('shippingAddressSnapshot'), t('deliveryEstimateSnapshot'),
    { name: 'deliveryWeightKgSnapshot', type: { decimal: 3 } }, t('couponCodeSnapshot'), t('couponDiscountType'), d2('couponDiscountValue'),
    t('platformId'), t('platformOrderId'),
    t('courierName'), t('courierConsignmentId'), t('trackingNumber'), t('trackingUrl'), t('courierStatus'), dt('courierSyncedAt'),
    dt('offloadedAt'), t('offloadPackageId'),
  ],
  foreignKeys: [
    fk('platformId', 'ref_order_platforms.id', true), fk('storeId', 'ref_stores.id', true), fk('couponId', 'ref_coupons.id', true),
    fk('deliveryZoneId', 'ref_delivery_zones.id', true),
    fk('customerId', 'users.id (not exported; name/phone/e-mail/address are stored on the order)', false),
    fk('createdById', 'users.id (not exported)', false), fk('deletedById', 'users.id (not exported)', false),
    fk('importBatchId', 'order import batch (not exported; plain column, see references.excluded)', false), fk('importRowId', 'order import row (not exported; plain column, see references.excluded)', false),
    fk('offloadPackageId', 'Phase 07 offload package (not exported; always empty for exported orders)', false),
  ],
};

export const ORDER_ITEMS: TableDef = {
  entity: 'order_items', file: 'csv/order_items.csv', model: 'OrderItem', table: 'order_items', primaryKey: 'id', partial: false, omitted: [],
  columns: [
    t('id'), t('orderId'), t('productId'), t('productVariationId'), t('productNameSnapshot'), t('skuSnapshot'), t('campaignId'),
    d2('unitPrice'), int('quantity'), d2('lineTotal'), d2('listPriceSnapshot'), d2('discountAmountSnapshot'), d2('purchasePriceSnapshot'),
    t('variationLabelSnapshot'), t('imageSnapshot'), { name: 'weightSnapshot', type: 'float' }, t('campaignNameSnapshot'),
  ],
  foreignKeys: [
    fk('orderId', 'orders.id', true), fk('productId', 'ref_products.id', true), fk('productVariationId', 'ref_product_variations.id', true),
    fk('campaignId', 'ref_campaigns.id', true),
  ],
};

export const PAYMENTS: TableDef = {
  entity: 'payments', file: 'csv/payments.csv', model: 'Payment', table: 'payments', primaryKey: 'id', partial: false,
  // Bikubuy has no separate refund table: a refund is a payment row (status REFUNDED), so refunds are in this file.
  omitted: [{ column: 'rawResponse', reason: 'raw payment-gateway payload; may contain sensitive payment data and is not part of the order record' }],
  columns: [t('id'), t('orderId'), t('gateway'), d2('amount'), t('status'), t('txnId'), t('recordedById'), t('source'), t('reason'), t('idempotencyKey'), d2('platformFeeAmount'), dt('createdAt')],
  foreignKeys: [fk('orderId', 'orders.id', true), fk('recordedById', 'users.id (not exported)', false)],
};

export const INVOICES: TableDef = {
  entity: 'invoices', file: 'csv/invoices.csv', model: 'Invoice', table: 'invoices', primaryKey: 'id', partial: false, omitted: [],
  columns: [t('id'), t('orderId'), t('invoiceNumber'), t('pdfUrl'), json('snapshot'), dt('createdAt')],
  foreignKeys: [fk('orderId', 'orders.id', true)],
};

export const ORDER_EVENTS: TableDef = {
  entity: 'order_events', file: 'csv/order_events.csv', model: 'OrderEvent', table: 'order_events', primaryKey: 'id', partial: false, omitted: [],
  columns: [
    t('id'), t('orderId'), t('orderNumberSnapshot'), t('type'), t('fromStatus'), t('toStatus'), t('fromPaymentStatus'), t('toPaymentStatus'),
    t('actorType'), t('actorId'), t('channel'), t('note'), json('metadata'), t('dedupeKey'), dt('createdAt'),
  ],
  foreignKeys: [fk('orderId', 'orders.id', true), fk('actorId', 'users.id (not exported)', false)],
};

export const STOCK_LEDGER: TableDef = {
  entity: 'stock_ledger', file: 'csv/stock_ledger.csv', model: 'StockLedger', table: 'stock_ledgers', primaryKey: 'id', partial: false, omitted: [],
  columns: [t('id'), t('inventoryId'), t('type'), int('quantity'), t('reason'), t('refOrderId'), t('dedupeKey'), t('createdById'), dt('createdAt')],
  foreignKeys: [fk('refOrderId', 'orders.id', true), fk('inventoryId', 'ref_inventory.id', true), fk('createdById', 'users.id (not exported)', false)],
};

export const INVOICE_DELIVERIES: TableDef = {
  entity: 'invoice_deliveries', file: 'csv/invoice_deliveries.csv', model: 'InvoiceDelivery', table: 'invoice_deliveries', primaryKey: 'id', partial: false, omitted: [],
  columns: [
    t('id'), t('batchId'), t('invoiceId'), t('orderId'), t('invoiceNumber'), t('orderNumber'), t('channel'), t('recipient'), t('dedupeKey'), t('status'),
    int('attempts'), t('providerId'), t('providerMessageId'), t('errorCode'), t('errorMessage'), t('requestedById'), t('requestId'),
    dt('createdAt'), dt('updatedAt'), dt('lastAttemptAt'), dt('sentAt'),
  ],
  foreignKeys: [fk('orderId', 'orders.id', true), fk('invoiceId', 'invoices.id', true), fk('requestedById', 'users.id (not exported)', false)],
};

export const ORDER_PRINT_LOGS: TableDef = {
  entity: 'order_print_logs', file: 'csv/order_print_logs.csv', model: 'OrderPrintLog', table: 'order_print_logs', primaryKey: 'id', partial: false, omitted: [],
  columns: [t('id'), t('batchId'), t('documentType'), t('orderId'), t('orderNumber'), t('printedById'), dt('printedAt')],
  foreignKeys: [fk('orderId', 'orders.id', true), fk('printedById', 'users.id (not exported)', false)],
};

// Reference files: only the rows the exported rows point at, and only identifying / business-meaningful columns. Original ids are kept.
export const REF_PLATFORMS: TableDef = {
  entity: 'ref_order_platforms', file: 'csv/ref_order_platforms.csv', model: 'OrderPlatform', table: 'order_platforms', primaryKey: 'id', partial: false, omitted: [],
  columns: [t('id'), t('key'), t('name'), t('type'), { name: 'isSystem', type: 'bool' }, { name: 'isActive', type: 'bool' }, dt('createdAt'), dt('updatedAt')],
  foreignKeys: [], referencedBy: ['orders.platformId'],
};
export const REF_STORES: TableDef = {
  entity: 'ref_stores', file: 'csv/ref_stores.csv', model: 'Store', table: 'stores', primaryKey: 'id', partial: true, omitted: [],
  columns: [t('id'), t('name'), t('slug')],
  foreignKeys: [], referencedBy: ['orders.storeId'],
};
export const REF_COUPONS: TableDef = {
  entity: 'ref_coupons', file: 'csv/ref_coupons.csv', model: 'Coupon', table: 'coupons', primaryKey: 'id', partial: true,
  // phoneNumber / generatedPhoneKey identify a customer; usage counters and validity windows are live state, not part of the order record
  omitted: [],
  columns: [t('id'), t('code'), t('discountType'), d2('discountValue'), t('discountScope')],
  foreignKeys: [], referencedBy: ['orders.couponId'],
};
export const REF_DELIVERY_ZONES: TableDef = {
  entity: 'ref_delivery_zones', file: 'csv/ref_delivery_zones.csv', model: 'DeliveryCharge', table: 'delivery_charges', primaryKey: 'id', partial: true, omitted: [],
  columns: [t('id'), t('zoneName'), t('division'), t('district'), { name: 'isDhaka', type: 'bool' }],
  foreignKeys: [], referencedBy: ['orders.deliveryZoneId'],
};
export const REF_CAMPAIGNS: TableDef = {
  entity: 'ref_campaigns', file: 'csv/ref_campaigns.csv', model: 'Campaign', table: 'campaigns', primaryKey: 'id', partial: true, omitted: [],
  columns: [t('id'), t('name'), dt('startsAt'), dt('endsAt')],
  foreignKeys: [], referencedBy: ['order_items.campaignId'],
};
export const REF_INVENTORY: TableDef = {
  entity: 'ref_inventory', file: 'csv/ref_inventory.csv', model: 'Inventory', table: 'inventory', primaryKey: 'id', partial: true, omitted: [],
  // the stock quantity is live state and is deliberately not exported; stock_ledger holds the order-related movements
  columns: [t('id'), t('productVariationId')],
  foreignKeys: [fk('productVariationId', 'ref_product_variations.id', true)], referencedBy: ['stock_ledger.inventoryId'],
};
export const REF_VARIATIONS: TableDef = {
  entity: 'ref_product_variations', file: 'csv/ref_product_variations.csv', model: 'ProductVariation', table: 'product_variations', primaryKey: 'id', partial: true, omitted: [],
  columns: [t('id'), t('productId'), t('sku')],
  foreignKeys: [fk('productId', 'ref_products.id', true)], referencedBy: ['order_items.productVariationId', 'ref_inventory.productVariationId'],
};
export const REF_PRODUCTS: TableDef = {
  entity: 'ref_products', file: 'csv/ref_products.csv', model: 'Product', table: 'products', primaryKey: 'id', partial: true, omitted: [],
  columns: [t('id'), t('name'), t('slug'), t('sku')],
  foreignKeys: [], referencedBy: ['order_items.productId', 'ref_product_variations.productId'],
};

export type RefKind = 'platforms' | 'stores' | 'coupons' | 'delivery_zones' | 'campaigns' | 'inventory' | 'variations' | 'products';
/**
 * Reference files in the order they are collected: inventory before variations before products, because an inventory row points at
 * a variation and a variation at a product, so every foreign key inside the package resolves to a row inside the package.
 * `delegate` is the Prisma client delegate used by the read-only store.
 */
export const REFERENCE_SPECS: { kind: RefKind; def: TableDef; label: string; delegate: string }[] = [
  { kind: 'platforms', def: REF_PLATFORMS, label: 'order platform', delegate: 'orderPlatform' },
  { kind: 'stores', def: REF_STORES, label: 'store', delegate: 'store' },
  { kind: 'coupons', def: REF_COUPONS, label: 'coupon', delegate: 'coupon' },
  { kind: 'delivery_zones', def: REF_DELIVERY_ZONES, label: 'delivery zone', delegate: 'deliveryCharge' },
  { kind: 'campaigns', def: REF_CAMPAIGNS, label: 'campaign', delegate: 'campaign' },
  { kind: 'inventory', def: REF_INVENTORY, label: 'inventory record', delegate: 'inventory' },
  { kind: 'variations', def: REF_VARIATIONS, label: 'product variation', delegate: 'productVariation' },
  { kind: 'products', def: REF_PRODUCTS, label: 'product', delegate: 'product' },
];

/** Foreign-key targets that are deliberately NOT exported, with the reason (manifest `references.excluded` and the README). */
export const EXCLUDED_REFERENCES: { table: string; referencedBy: string[]; reason: string }[] = [
  {
    table: 'users', referencedBy: ['orders.customerId', 'orders.createdById', 'orders.deletedById', 'payments.recordedById', 'order_events.actorId', 'stock_ledger.createdById', 'invoice_deliveries.requestedById', 'order_print_logs.printedById'],
    reason: 'user accounts hold credentials and personal profile data and are not part of an order record. The ids stay as opaque values; the customer name, phone, e-mail and address are stored on the order itself.',
  },
  {
    table: 'order import batches / rows', referencedBy: ['orders.importBatchId', 'orders.importRowId'],
    reason: 'bookkeeping of the historical-import tool (plain id columns without a foreign key). The source system, external order id and external statuses are stored on the order.',
  },
  {
    table: 'order offload packages (Phase 07)', referencedBy: ['orders.offloadPackageId'],
    reason: 'offloaded orders are excluded from this archive, so the column is empty for every exported order.',
  },
  {
    table: 'print and invoice-send batches', referencedBy: ['order_print_logs.batchId', 'invoice_deliveries.batchId'],
    reason: 'plain grouping ids with no table behind them; nothing to export.',
  },
];

/** Order rows first, then the rows that belong to them, then the reference files (the order inside the ZIP). */
export const ARCHIVE_TABLES: TableDef[] = [
  ORDERS, ORDER_ITEMS, PAYMENTS, INVOICES, ORDER_EVENTS, STOCK_LEDGER, INVOICE_DELIVERIES, ORDER_PRINT_LOGS, ...REFERENCE_SPECS.map((r) => r.def),
];

/** Child tables and the column that holds the owning order's id. */
export const CHILD_TABLES: { def: TableDef; orderColumn: string }[] = [
  { def: ORDER_ITEMS, orderColumn: 'orderId' },
  { def: PAYMENTS, orderColumn: 'orderId' },
  { def: INVOICES, orderColumn: 'orderId' },
  { def: ORDER_EVENTS, orderColumn: 'orderId' },
  { def: STOCK_LEDGER, orderColumn: 'refOrderId' },
  { def: INVOICE_DELIVERIES, orderColumn: 'orderId' },
  { def: ORDER_PRINT_LOGS, orderColumn: 'orderId' },
];

/** Prisma `select` for a table: exactly its columns (so an omitted column such as Payment.rawResponse is never even read). */
export const selectOf = (def: TableDef): Record<string, true> => Object.fromEntries(def.columns.map((c) => [c.name, true as const]));
