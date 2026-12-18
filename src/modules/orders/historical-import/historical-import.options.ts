/**
 * PHASE 08A — HISTORICAL ORDER IMPORT: options, field aliases and status vocabularies.
 *
 * PURE (no Nest / Prisma imports, erasable TypeScript only) so it runs under plain `node --test`.
 *
 * This workflow is NOT the Order CSV Bulk Management and NOT the third-party CSV importer. It moves the order history of an
 * OLDER e-commerce system into Bikubuy as read-only history: original dates, compatible statuses, legacy amounts and
 * legacy references are preserved; nothing is priced, stocked, paid, e-mailed or shipped.
 */

import { HISTORICAL_IMPORT_SOURCE } from '../order-historical.util';
export { HISTORICAL_IMPORT_SOURCE };
export const HISTORICAL_ADAPTER_KEY = 'historical-legacy-v1';
/** importSource written on every historical order: `legacy-<sourceKey>`. (importSource, externalOrderId) is UNIQUE in the database. */
export const HISTORICAL_SOURCE_PREFIX = 'legacy-'; // batch.source label only (`legacy-<sourceKey>`); NEVER used to classify orders
export const SOURCE_KEY_RE = /^[a-z0-9][a-z0-9_-]{1,38}[a-z0-9]$/;

/**
 * Resource limits. Defaults are deliberately conservative (the whole upload is held in memory, parsed, and stored row by row);
 * each can be raised or lowered with an environment variable, always inside a hard ceiling. Throughput at these sizes has NOT been
 * load-tested: raise the limits only after testing on your own data and database.
 */
export interface HistoricalLimits {
  maxBytes: number;
  maxOrders: number;
  maxLinesPerOrder: number;
  /** total records across ALL uploaded tables (orders + items + customers + ...) */
  maxRecords: number;
  /** serialized size of one order's slice (order + its items, payments, customer ...) */
  maxOrderBytes: number;
  /** previews running at the same time in one server process */
  maxConcurrentPreviews: number;
}
const LIMIT_SPEC: Record<keyof HistoricalLimits, { env: string; def: number; min: number; max: number }> = {
  maxBytes: { env: 'HISTORICAL_IMPORT_MAX_BYTES', def: 10 * 1024 * 1024, min: 1024, max: 100 * 1024 * 1024 },
  maxOrders: { env: 'HISTORICAL_IMPORT_MAX_ORDERS', def: 5000, min: 1, max: 50000 },
  maxLinesPerOrder: { env: 'HISTORICAL_IMPORT_MAX_LINES_PER_ORDER', def: 200, min: 1, max: 1000 },
  maxRecords: { env: 'HISTORICAL_IMPORT_MAX_RECORDS', def: 60000, min: 1, max: 500000 },
  maxOrderBytes: { env: 'HISTORICAL_IMPORT_MAX_ORDER_BYTES', def: 256 * 1024, min: 1024, max: 4 * 1024 * 1024 },
  maxConcurrentPreviews: { env: 'HISTORICAL_IMPORT_MAX_CONCURRENT_PREVIEWS', def: 2, min: 1, max: 10 },
};
/** Reads the limits from the environment; an unset, non-numeric or out-of-range value falls back to the default / is clamped. */
export function historicalLimits(env: Record<string, string | undefined> = process.env): HistoricalLimits {
  const out = {} as HistoricalLimits;
  for (const k of Object.keys(LIMIT_SPEC) as (keyof HistoricalLimits)[]) {
    const s = LIMIT_SPEC[k];
    const n = Number(env[s.env]);
    out[k] = Number.isFinite(n) && Number.isInteger(n) && n > 0 ? Math.min(Math.max(n, s.min), s.max) : s.def;
  }
  return out;
}
export const HISTORICAL_MAX_BYTES = historicalLimits().maxBytes; // multer's fileSize (controller) is fixed at startup
export const HISTORICAL_MIN_YEAR = 1990;

export const ORDER_STATUS_VALUES = [
  'PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY',
] as const;
export const PAYMENT_STATUS_VALUES = ['UNPAID', 'PAID', 'PARTIALLY_PAID', 'REFUNDED', 'FAILED'] as const;
export type OrderStatusName = (typeof ORDER_STATUS_VALUES)[number];
export type PaymentStatusName = (typeof PAYMENT_STATUS_VALUES)[number];

export type TableName = 'orders' | 'items' | 'customers' | 'addresses' | 'products' | 'variations' | 'payments' | 'shipments';

/**
 * Default legacy column names per logical field (first non-empty wins; matching is case-insensitive and supports dotted
 * paths such as "billing.email"). Anything a legacy system names differently is overridden with options.fields, which is
 * exactly what the 08B column-mapping screen will edit.
 */
export const DEFAULT_FIELD_ALIASES: Record<TableName, Record<string, string[]>> = {
  orders: {
    id: ['id', 'order_id', 'orderid', 'entity_id'],
    number: ['number', 'order_number', 'ordernumber', 'order_no', 'increment_id', 'invoice_no'],
    createdAt: ['created_at', 'createdat', 'date_created', 'order_date', 'date_added', 'placed_at', 'date'],
    updatedAt: ['updated_at', 'updatedat', 'date_modified', 'date_updated', 'modified_at'],
    status: ['status', 'order_status'],
    paymentStatus: ['payment_status', 'paymentstatus'],
    paymentMethod: ['payment_method', 'paymentmethod', 'payment_method_title', 'payment_gateway'],
    customerId: ['customer_id', 'customerid', 'user_id'],
    customerName: ['customer_name', 'billing_name', 'billing.name', 'customer.name', 'name'],
    customerPhone: ['customer_phone', 'billing_phone', 'billing.phone', 'customer.phone', 'phone', 'mobile'],
    customerEmail: ['customer_email', 'billing_email', 'billing.email', 'customer.email', 'email'],
    subtotal: ['subtotal', 'sub_total', 'items_total'],
    discount: ['discount', 'discount_total', 'discount_amount', 'coupon_discount'],
    shipping: ['shipping', 'shipping_total', 'shipping_cost', 'shipping_fee', 'delivery_charge', 'delivery_fee'],
    fee: ['fee', 'fees', 'platform_fee', 'service_fee'],
    total: ['total', 'grand_total', 'order_total', 'total_amount'],
    couponCode: ['coupon_code', 'coupon', 'voucher_code'],
    deliveryZone: ['delivery_zone', 'shipping_zone', 'shipping_area'],
    shippingAddressId: ['shipping_address_id', 'address_id'],
    addressLine1: ['shipping_address', 'shipping_address_1', 'shipping.address1', 'shipping.address', 'address', 'address_1', 'address1', 'street'],
    addressLine2: ['shipping_address_2', 'shipping.address2', 'address_2', 'address2'],
    addressCity: ['shipping_city', 'shipping.city', 'city'],
    addressState: ['shipping_state', 'shipping.state', 'shipping_district', 'district', 'state', 'division'],
    addressArea: ['shipping_area_name', 'shipping.area', 'area', 'thana', 'upazila'],
    addressPostcode: ['shipping_postcode', 'shipping.postcode', 'postcode', 'zip', 'postal_code'],
    addressCountry: ['shipping_country', 'shipping.country', 'country'],
    addressLandmark: ['landmark', 'shipping.landmark'],
    addressPhone: ['shipping_phone', 'shipping.phone'],
  },
  items: {
    orderId: ['order_id', 'orderid'],
    productId: ['product_id', 'productid'],
    variationId: ['variation_id', 'variant_id', 'variationid'],
    sku: ['sku', 'product_sku', 'model'],
    name: ['name', 'product_name', 'title'],
    quantity: ['quantity', 'qty'],
    unitPrice: ['price', 'unit_price', 'unitprice'],
    lineTotal: ['total', 'line_total', 'linetotal', 'subtotal'],
    variationLabel: ['variation', 'variation_label', 'variant', 'options'],
  },
  customers: {
    id: ['id', 'customer_id', 'user_id'],
    name: ['name', 'full_name'],
    phone: ['phone', 'mobile', 'telephone'],
    email: ['email'],
  },
  addresses: {
    id: ['id', 'address_id'],
    line1: ['address', 'address_1', 'address1', 'street', 'line1'],
    line2: ['address_2', 'address2', 'line2'],
    city: ['city'],
    state: ['state', 'district', 'division'],
    area: ['area', 'thana', 'upazila'],
    postcode: ['postcode', 'zip', 'postal_code'],
    country: ['country'],
    landmark: ['landmark'],
    phone: ['phone', 'mobile'],
  },
  products: {
    id: ['id', 'product_id'],
    sku: ['sku', 'model'],
    name: ['name', 'title'],
  },
  variations: {
    id: ['id', 'variation_id', 'variant_id'],
    sku: ['sku'],
    name: ['name', 'title'],
  },
  payments: {
    orderId: ['order_id', 'orderid'],
    id: ['id', 'payment_id'],
    method: ['method', 'payment_method', 'gateway'],
    amount: ['amount', 'paid_amount'],
    status: ['status', 'payment_status'],
    paidAt: ['paid_at', 'created_at', 'date', 'date_added'],
    txnRef: ['transaction_id', 'txn_id', 'reference', 'txn_ref'],
  },
  shipments: {
    orderId: ['order_id', 'orderid'],
    courier: ['courier', 'courier_name', 'carrier', 'shipping_method'],
    consignmentId: ['consignment_id', 'consignment', 'cn_number'],
    trackingNumber: ['tracking_number', 'tracking_no', 'tracking_id', 'awb'],
    trackingUrl: ['tracking_url', 'tracking_link'],
    status: ['status', 'shipment_status', 'delivery_status'],
  },
};

/** Legacy status words (normalised: lower-case, separators collapsed to single spaces) -> Bikubuy OrderStatus. */
export const DEFAULT_STATUS_MAP: Record<string, OrderStatusName> = {
  pending: 'PENDING', 'pending payment': 'PENDING', 'on hold': 'PENDING', 'awaiting payment': 'PENDING', new: 'PENDING', placed: 'PENDING',
  confirmed: 'CONFIRMED', approved: 'CONFIRMED',
  processing: 'PROCESSING', 'in progress': 'PROCESSING', packed: 'PROCESSING', packing: 'PROCESSING',
  'ready to ship': 'READY_TO_SHIP', 'ready for shipping': 'READY_TO_SHIP', 'ready for pickup': 'READY_TO_SHIP',
  shipped: 'SHIPPED', dispatched: 'SHIPPED', 'in transit': 'SHIPPED', 'out for delivery': 'SHIPPED', shipping: 'SHIPPED',
  completed: 'COMPLETED', complete: 'COMPLETED', delivered: 'COMPLETED', fulfilled: 'COMPLETED', done: 'COMPLETED', closed: 'COMPLETED',
  cancelled: 'CANCELLED', canceled: 'CANCELLED', void: 'CANCELLED', rejected: 'CANCELLED', declined: 'CANCELLED',
  returned: 'RETURNED', 'return': 'RETURNED',
  refunded: 'REFUNDED',
  'failed delivery': 'FAILED_DELIVERY', undelivered: 'FAILED_DELIVERY', 'delivery failed': 'FAILED_DELIVERY',
};
/** A bare "failed" / "partially refunded" is deliberately NOT mapped: it is ambiguous between payment and delivery. */

export const DEFAULT_PAYMENT_STATUS_MAP: Record<string, PaymentStatusName> = {
  paid: 'PAID', 'fully paid': 'PAID', captured: 'PAID', success: 'PAID', succeeded: 'PAID', complete: 'PAID', completed: 'PAID', settled: 'PAID',
  unpaid: 'UNPAID', pending: 'UNPAID', awaiting: 'UNPAID', 'awaiting payment': 'UNPAID', 'not paid': 'UNPAID', due: 'UNPAID', cod: 'UNPAID',
  'partially paid': 'PARTIALLY_PAID', partial: 'PARTIALLY_PAID', 'part paid': 'PARTIALLY_PAID',
  refunded: 'REFUNDED', 'fully refunded': 'REFUNDED',
  failed: 'FAILED', declined: 'FAILED', error: 'FAILED',
};

export interface HistoricalImportOptions {
  /** Stable id of the legacy system, e.g. "oldshop". Becomes importSource "legacy-oldshop". */
  sourceKey: string;
  /** Human label shown as the order's source name. */
  sourceLabel: string;
  /** Orders are numbered `<prefix>-<legacy number>`; legacy numbers never consume Bikubuy's own sequence. */
  orderNumberPrefix: string;
  /** Offset applied to legacy timestamps that carry no zone, e.g. "+06:00". */
  utcOffset: string;
  statusMap: Record<string, OrderStatusName>;
  paymentStatusMap: Record<string, PaymentStatusName>;
  /** EMAIL: link to an existing customer account only on one exact e-mail match. NONE: never link. No account is ever created. */
  linkCustomers: 'EMAIL' | 'NONE';
  /** Write Payment ledger rows (they appear in accounting reports on their ORIGINAL dates). Default false. */
  recordPayments: boolean;
  /** PLACEHOLDER keeps the line against a hidden system product; REJECT makes such an order a row error. */
  unmatchedProducts: 'PLACEHOLDER' | 'REJECT';
  fields: Partial<Record<TableName, Record<string, string>>>;
  /** legacy product id / legacy SKU -> Bikubuy SKU, for products that were renamed or re-coded. */
  productMap: Record<string, string>;
}

const OPTION_KEYS = [
  'sourceKey', 'sourceLabel', 'orderNumberPrefix', 'utcOffset', 'statusMap', 'paymentStatusMap', 'linkCustomers',
  'recordPayments', 'unmatchedProducts', 'fields', 'productMap',
] as const;
const FIELD_PATH_RE = /^[A-Za-z0-9_][A-Za-z0-9_. -]{0,78}$/;
const MAX_MAP_ENTRIES = 300;
const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** lower-case, trim, collapse runs of space / _ / - into one space. */
export function normalizeWord(v: unknown): string {
  return String(v ?? '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
}

export type ParsedOptions = { ok: true; options: HistoricalImportOptions } | { ok: false; errors: string[] };

/** Validates untrusted options. Unknown keys are rejected so a typo never silently falls back to a default. */
export function parseHistoricalOptions(input: unknown): ParsedOptions {
  const errors: string[] = [];
  if (!isPlain(input)) return { ok: false, errors: ['options must be a JSON object'] };
  for (const k of Object.keys(input)) {
    if (!(OPTION_KEYS as readonly string[]).includes(k)) errors.push(`Unknown option "${k.slice(0, 40)}"`);
  }

  const sourceKey = typeof input.sourceKey === 'string' ? input.sourceKey.trim().toLowerCase() : '';
  if (!SOURCE_KEY_RE.test(sourceKey)) {
    errors.push('sourceKey is required: 3-40 characters, lower-case letters, digits, "-" or "_" (e.g. "oldshop")');
  }

  let sourceLabel = `Legacy ${sourceKey}`;
  if (input.sourceLabel !== undefined) {
    if (typeof input.sourceLabel !== 'string' || input.sourceLabel.trim().length < 1 || input.sourceLabel.trim().length > 60) {
      errors.push('sourceLabel must be 1-60 characters');
    } else sourceLabel = input.sourceLabel.trim();
  }

  let orderNumberPrefix = 'LEG';
  if (input.orderNumberPrefix !== undefined) {
    const p = typeof input.orderNumberPrefix === 'string' ? input.orderNumberPrefix.trim().toUpperCase() : '';
    if (!/^[A-Z0-9]{1,12}$/.test(p)) errors.push('orderNumberPrefix must be 1-12 letters or digits');
    else orderNumberPrefix = p;
  }

  let utcOffset = '+00:00';
  if (input.utcOffset !== undefined) {
    const m = typeof input.utcOffset === 'string' ? /^([+-])(\d{2}):(\d{2})$/.exec(input.utcOffset.trim()) : null;
    if (!m || Number(m[2]) > 14 || Number(m[3]) > 59) errors.push('utcOffset must look like "+06:00" or "-05:00"');
    else utcOffset = `${m[1]}${m[2]}:${m[3]}`;
  }

  const statusMap = parseWordMap(input.statusMap, 'statusMap', ORDER_STATUS_VALUES, errors) as Record<string, OrderStatusName>;
  const paymentStatusMap = parseWordMap(input.paymentStatusMap, 'paymentStatusMap', PAYMENT_STATUS_VALUES, errors) as Record<string, PaymentStatusName>;

  let linkCustomers: 'EMAIL' | 'NONE' = 'EMAIL';
  if (input.linkCustomers !== undefined) {
    if (input.linkCustomers === 'EMAIL' || input.linkCustomers === 'NONE') linkCustomers = input.linkCustomers;
    else errors.push('linkCustomers must be "EMAIL" or "NONE"');
  }
  let recordPayments = false;
  if (input.recordPayments !== undefined) {
    if (typeof input.recordPayments === 'boolean') recordPayments = input.recordPayments;
    else errors.push('recordPayments must be true or false');
  }
  let unmatchedProducts: 'PLACEHOLDER' | 'REJECT' = 'PLACEHOLDER';
  if (input.unmatchedProducts !== undefined) {
    if (input.unmatchedProducts === 'PLACEHOLDER' || input.unmatchedProducts === 'REJECT') unmatchedProducts = input.unmatchedProducts;
    else errors.push('unmatchedProducts must be "PLACEHOLDER" or "REJECT"');
  }

  const fields: HistoricalImportOptions['fields'] = {};
  if (input.fields !== undefined) {
    if (!isPlain(input.fields)) errors.push('fields must be an object');
    else {
      for (const [table, map] of Object.entries(input.fields)) {
        if (!hasOwn(DEFAULT_FIELD_ALIASES, table)) { errors.push(`fields: unknown table "${table.slice(0, 30)}"`); continue; }
        if (!isPlain(map)) { errors.push(`fields.${table} must be an object`); continue; }
        const clean: Record<string, string> = {};
        for (const [logical, path] of Object.entries(map)) {
          if (!hasOwn(DEFAULT_FIELD_ALIASES[table as TableName], logical)) { errors.push(`fields.${table}: unknown field "${logical.slice(0, 30)}"`); continue; }
          if (typeof path !== 'string' || !FIELD_PATH_RE.test(path.trim()) || /(^|\.)(__proto__|constructor|prototype)(\.|$)/i.test(path)) {
            errors.push(`fields.${table}.${logical} must be a plain column name or dotted path`);
            continue;
          }
          clean[logical] = path.trim();
        }
        fields[table as TableName] = clean;
      }
    }
  }

  const productMap: Record<string, string> = Object.create(null) as Record<string, string>;
  if (input.productMap !== undefined) {
    if (!isPlain(input.productMap)) errors.push('productMap must be an object');
    else {
      const entries = Object.entries(input.productMap);
      if (entries.length > 20000) errors.push('productMap has too many entries');
      for (const [k, v] of entries) {
        if (k === '__proto__' || k === 'constructor' || typeof v !== 'string' || !v.trim() || v.length > 100 || k.length > 120) { errors.push('productMap entries must map a legacy id/SKU to a current catalog SKU'); break; }
        productMap[k.trim().toLowerCase()] = v.trim();
      }
    }
  }

  if (errors.length) return { ok: false, errors: errors.slice(0, 25) };
  return {
    ok: true,
    options: { sourceKey, sourceLabel, orderNumberPrefix, utcOffset, statusMap, paymentStatusMap, linkCustomers, recordPayments, unmatchedProducts, fields, productMap },
  };
}

function parseWordMap(input: unknown, name: string, allowed: readonly string[], errors: string[]): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  if (input === undefined) return out;
  if (!isPlain(input)) { errors.push(`${name} must be an object`); return out; }
  const entries = Object.entries(input);
  if (entries.length > MAX_MAP_ENTRIES) { errors.push(`${name} has more than ${MAX_MAP_ENTRIES} entries`); return out; }
  for (const [k, v] of entries) {
    const key = normalizeWord(k);
    if (!key || key.length > 100 || k === '__proto__' || k === 'constructor' || k === 'prototype') { errors.push(`${name}: invalid legacy value "${k.slice(0, 30)}"`); continue; }
    if (typeof v !== 'string' || !allowed.includes(v)) { errors.push(`${name}["${k.slice(0, 30)}"] must be one of ${allowed.join(', ')}`); continue; }
    out[key] = v;
  }
  return out;
}

/** Own-property lookup: a legacy value such as "constructor" or "toString" must never resolve to an Object.prototype member. */
export function lookupOwn<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

/** Order.importSource of every historical order: the one reserved identifier (exact match, see order-historical.util.ts). */
export function importSourceFor(_options?: Pick<HistoricalImportOptions, 'sourceKey'>): string {
  return HISTORICAL_IMPORT_SOURCE;
}

/** OrderImportBatch.source label (`legacy-<sourceKey>`): groups re-uploads of the same file per legacy system. Not an order classifier. */
export function batchSourceFor(options: Pick<HistoricalImportOptions, 'sourceKey'>): string {
  return `${HISTORICAL_SOURCE_PREFIX}${options.sourceKey}`;
}
