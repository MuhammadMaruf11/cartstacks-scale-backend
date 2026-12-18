// PHASE 11EG - PRODUCT-STYLE ORDER ACTIONS & BULK OPERATIONS: pure rules (no Nest, no Prisma, no imports), so they run
// under plain Node and are unit-testable without a database.
//
// These functions only DECIDE ("may this order take this action, and if not, why"). Nothing here writes. The services
// ask them for a verdict and then call the SAME single-order services the order screens use (OrdersService /
// OrderCrudService), which re-check everything against the live row under a lock. A verdict computed from a stale read can
// therefore never cause a wrong write; at worst the single-order service refuses and the bulk result says why.
//
// The single-order delete rule (orderDeleteBlocker) is shared: OrdersService.remove() and the bulk delete both use it, so
// the two paths can never disagree.

// 11EK: the one platform-change rule table (pure module, so this file still runs under plain Node).
import { PLATFORM_CHANGE_STATUSES } from '../platform/order-platform-rules.util';

export type OrderKindName = 'WEBSITE' | 'THIRD_PARTY';

export const BULK_STATUS_TARGETS = [
  'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'CANCELLED', 'FAILED_DELIVERY', 'RETURNED', 'REFUNDED',
] as const;
export type BulkStatusTarget = (typeof BULK_STATUS_TARGETS)[number];

/** Money-moving / ledger-sensitive payment values are single-order actions (refund has its own permission and amount). */
export const BULK_PAYMENT_TARGETS = ['PAID', 'UNPAID'] as const;
export type BulkPaymentTarget = (typeof BULK_PAYMENT_TARGETS)[number];

/** The four final outcomes plus CANCELLED: every exit from them is a "reopen" (needs orders.force_process, moves stock). */
export const REOPEN_ORIGIN_STATUSES: readonly string[] = ['COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY'];

export const THIRD_PARTY_CHANNELS_FOR_BULK = ['FACEBOOK', 'INSTAGRAM', 'WHATSAPP', 'TIKTOK', 'WEBSITE', 'OTHER'] as const;
export const ALL_CHANNELS = ['BIKUBUY', ...THIRD_PARTY_CHANNELS_FOR_BULK] as const;

export const EXPORT_MAX_IDS = 500;
export const EXPORT_MAX_FILTER_ROWS = 2000;
export const EXPORT_LINE_CAP = 20_000;

const MONEY_MAX = 9_999_999_999.99;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

// ------------------------------------------------------------------------------------------------------------ status
export type StatusVerdict = { kind: 'eligible' } | { kind: 'unchanged' } | { kind: 'skipped'; reason: string };

/**
 * One order against a requested bulk target. `transitions` is the live ALLOWED_STATUS_TRANSITIONS table (passed in so this
 * file stays import-free). Anything the single-order path would refuse is skipped here with the same idea of "why"; reopening a
 * finished order is never done in bulk (it re-deducts stock and needs orders.force_process).
 */
export function classifyStatusChange(
  current: string,
  target: string,
  transitions: Readonly<Record<string, readonly string[]>>,
): StatusVerdict {
  if (!(BULK_STATUS_TARGETS as readonly string[]).includes(target)) {
    return { kind: 'skipped', reason: `Bulk actions do not support moving orders to ${target}` };
  }
  if (current === target) return { kind: 'unchanged' };
  if (REOPEN_ORIGIN_STATUSES.includes(current)) {
    return {
      kind: 'skipped',
      reason: `Order is ${current}; reopening a finished order needs the force-process permission and is done on the single order`,
    };
  }
  const allowed = transitions[current] ?? [];
  if (!allowed.includes(target)) {
    return {
      kind: 'skipped',
      reason: allowed.length
        ? `Order is ${current}; it can move to ${allowed.join(' / ')}, not to ${target}`
        : `Order is ${current}; it cannot be moved`,
    };
  }
  return { kind: 'eligible' };
}

// ----------------------------------------------------------------------------------------------------------- payment
export interface PaymentFacts {
  orderStatus: string;
  paymentStatus: string;
  /** What the payment rows add up to (summarisePayments().derivedStatus). Falls back to paymentStatus. */
  derivedStatus?: string | null;
  /** receiptBlockedMessage(orderStatus, target) computed by the caller from the authoritative ledger rules. */
  receiptBlocked?: string | null;
}

export function classifyPaymentChange(f: PaymentFacts, target: string): StatusVerdict {
  if (!(BULK_PAYMENT_TARGETS as readonly string[]).includes(target)) {
    return { kind: 'skipped', reason: `Bulk actions only set payment to ${BULK_PAYMENT_TARGETS.join(' or ')}; use the single order for ${target}` };
  }
  const derived = f.derivedStatus ?? f.paymentStatus;
  if (f.paymentStatus === target && derived === target) return { kind: 'unchanged' };
  if (f.paymentStatus === 'REFUNDED') return { kind: 'skipped', reason: 'A refunded payment is final and cannot be changed' };
  if (f.receiptBlocked) return { kind: 'skipped', reason: f.receiptBlocked };
  if (target === 'UNPAID' && (f.paymentStatus === 'PAID' || f.paymentStatus === 'PARTIALLY_PAID')) {
    return { kind: 'skipped', reason: 'Money already recorded cannot be reverted to unpaid; record a refund on the single order instead' };
  }
  if (f.paymentStatus === 'PARTIALLY_PAID' && target === 'PAID') {
    return { kind: 'skipped', reason: 'This order is partly paid; record the remaining amount on the single order' };
  }
  return { kind: 'eligible' };
}

// ------------------------------------------------------------------------------------------------------ delete / restore
export interface DeleteFacts {
  kind: OrderKindName;
  status: string;
  paymentStatus: string;
  deletedAt?: Date | string | null;
}

/**
 * null = the order may be soft-deleted. SINGLE source of truth for OrdersService.remove() and the bulk delete.
 *
 * WEBSITE      only CANCELLED (a PENDING one still holds reserved stock; cancel it first so the stock is returned).
 * THIRD_PARTY  CANCELLED, or PENDING with no payment recorded. A third-party order never moved Bikubuy stock, so a pending one
 *              holds nothing. The row is only SOFT-deleted: it keeps its (platform, platform order id) identity, so the same
 *              external order can still not be recorded twice, and Restore brings it back untouched.
 */
export function orderDeleteBlocker(o: DeleteFacts): string | null {
  if (o.deletedAt) return 'Order is already deleted';
  if (o.kind === 'THIRD_PARTY') {
    if (o.status === 'CANCELLED') return null;
    if (o.status === 'PENDING') {
      return o.paymentStatus === 'UNPAID'
        ? null
        : 'This third-party order has a payment recorded. Cancel it first, then delete it if needed.';
    }
    return 'A third-party order can only be deleted while it is Pending (unpaid) or Cancelled';
  }
  if (o.status === 'PENDING') {
    return 'This order is still pending and holds reserved stock, so it cannot be deleted. Cancel the order first (this returns its stock and records the ledger entries), then delete it if needed.';
  }
  if (o.status !== 'CANCELLED') return 'Only cancelled orders can be deleted';
  return null;
}

export function classifyDelete(o: DeleteFacts): StatusVerdict {
  if (o.deletedAt) return { kind: 'unchanged' };
  const blocker = orderDeleteBlocker(o);
  return blocker ? { kind: 'skipped', reason: blocker } : { kind: 'eligible' };
}

export function classifyRestore(o: { deletedAt?: Date | string | null }): StatusVerdict {
  return o.deletedAt ? { kind: 'eligible' } : { kind: 'unchanged' };
}

// ---------------------------------------------------------------------------------------------------------- bulk edit
export interface BulkEditChanges {
  sourcePlatform?: string;
  deliveryCharge?: number;
  discountAmount?: number;
  paymentMethod?: string;
  externalStatus?: string;
  externalPaymentStatus?: string;
}
export const BULK_EDIT_FIELDS = [
  'sourcePlatform', 'deliveryCharge', 'discountAmount', 'paymentMethod', 'externalStatus', 'externalPaymentStatus',
] as const;
export const BULK_EDIT_MONEY_FIELDS = ['deliveryCharge', 'discountAmount'] as const;
/** Fields that only exist on a third-party order (the source's own words / payment text). */
export const BULK_EDIT_THIRD_PARTY_ONLY = ['paymentMethod', 'externalStatus', 'externalPaymentStatus'] as const;

const TEXT_LIMITS: Record<string, number> = { paymentMethod: 40, externalStatus: 60, externalPaymentStatus: 60 };

export function bulkEditFieldsPresent(c: BulkEditChanges | null | undefined): string[] {
  if (!c) return [];
  return BULK_EDIT_FIELDS.filter((k) => (c as Record<string, unknown>)[k] !== undefined);
}

export function touchesMoney(c: BulkEditChanges | null | undefined): boolean {
  return BULK_EDIT_MONEY_FIELDS.some((k) => c?.[k] !== undefined);
}

/** Request-level validation of the edit values (shape and ranges; per-order rules come later). [] = fine. */
export function validateBulkEditChanges(c: BulkEditChanges | null | undefined): string[] {
  const p: string[] = [];
  const present = bulkEditFieldsPresent(c);
  if (!c || present.length === 0) return ['Choose at least one field to change'];
  const unknown = Object.keys(c).filter((k) => !(BULK_EDIT_FIELDS as readonly string[]).includes(k));
  if (unknown.length) p.push(`Unsupported field(s): ${unknown.join(', ')}`);
  if (c.sourcePlatform !== undefined && !(ALL_CHANNELS as readonly string[]).includes(c.sourcePlatform)) {
    p.push(`sourcePlatform must be one of ${ALL_CHANNELS.join(', ')}`);
  }
  for (const k of BULK_EDIT_MONEY_FIELDS) {
    const v = c[k];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MONEY_MAX || Math.round(v * 100) / 100 !== v) {
      p.push(`${k} must be an amount of 0 or more with at most 2 decimals`);
    }
  }
  for (const k of BULK_EDIT_THIRD_PARTY_ONLY) {
    const v = c[k];
    if (v === undefined) continue;
    if (typeof v !== 'string' || !v.trim()) p.push(`${k} must not be empty`);
    else if (CONTROL_CHARS.test(v)) p.push(`${k} must not contain line breaks or control characters`);
    else if (v.trim().length > TEXT_LIMITS[k]) p.push(`${k} is longer than ${TEXT_LIMITS[k]} characters`);
  }
  return p;
}

export interface EditFacts {
  kind: OrderKindName;
  status: string;
  deletedAt?: Date | string | null;
  /** Staff-entered website order (createdById set). Storefront checkouts keep their channel. */
  createdByStaff: boolean;
  sourcePlatform?: string | null;
  deliveryCharge?: number | string | null;
  discountAmount?: number | string | null;
  paymentMethod?: string | null;
  externalStatus?: string | null;
  externalPaymentStatus?: string | null;
  /** thirdPartyMoneyEditBlocker(...) result for a third-party order (null = money may be edited). */
  moneyBlocker?: string | null;
}

export type EditVerdict =
  | { kind: 'eligible'; fields: string[] }
  | { kind: 'unchanged' }
  | { kind: 'skipped'; reason: string };

const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
const sameMoney = (a: unknown, b: unknown) => Math.round(Number(a ?? 0) * 100) === Math.round(Number(b ?? 0) * 100);

/** One order against the requested field changes. All-or-nothing per order: an inapplicable field skips the whole order. */
export function classifyBulkEdit(o: EditFacts, c: BulkEditChanges): EditVerdict {
  if (o.deletedAt) return { kind: 'skipped', reason: 'Order is deleted; restore it first' };

  const tpOnly = BULK_EDIT_THIRD_PARTY_ONLY.filter((k) => c[k] !== undefined);
  if (o.kind === 'WEBSITE' && tpOnly.length) {
    return { kind: 'skipped', reason: `${tpOnly.join(', ')} apply to third-party orders only` };
  }
  if (c.sourcePlatform !== undefined) {
    if (o.kind === 'THIRD_PARTY' && c.sourcePlatform === 'BIKUBUY') {
      return { kind: 'skipped', reason: 'Website orders use the website channel; a third-party order keeps its own platform' };
    }
    // 11EK platform rules: R1 a website order never changes platform; R2 a third-party order changes channel only while PENDING / CONFIRMED.
    if (o.kind === 'WEBSITE' && !same(c.sourcePlatform, o.sourcePlatform)) {
      return { kind: 'skipped', reason: 'A website order always stays on the Website platform and cannot be moved to another platform' };
    }
    if (o.kind === 'THIRD_PARTY' && !same(c.sourcePlatform, o.sourcePlatform) && !(PLATFORM_CHANGE_STATUSES as readonly string[]).includes(o.status)) {
      return { kind: 'skipped', reason: `The platform of a third-party order can only be changed while it is ${PLATFORM_CHANGE_STATUSES.join(' or ')} (this order is ${o.status})` };
    }
  }

  const fields: string[] = [];
  if (c.sourcePlatform !== undefined && !same(c.sourcePlatform, o.sourcePlatform)) fields.push('sourcePlatform');
  if (c.paymentMethod !== undefined && !same(c.paymentMethod.trim(), o.paymentMethod)) fields.push('paymentMethod');
  if (c.externalStatus !== undefined && !same(c.externalStatus.trim(), o.externalStatus)) fields.push('externalStatus');
  if (c.externalPaymentStatus !== undefined && !same(c.externalPaymentStatus.trim(), o.externalPaymentStatus)) fields.push('externalPaymentStatus');

  const moneyChanged =
    (c.deliveryCharge !== undefined && !sameMoney(c.deliveryCharge, o.deliveryCharge)) ||
    (c.discountAmount !== undefined && !sameMoney(c.discountAmount, o.discountAmount));
  if (moneyChanged) {
    if (o.kind === 'THIRD_PARTY' && o.moneyBlocker) return { kind: 'skipped', reason: o.moneyBlocker };
    if (o.kind === 'WEBSITE' && o.status !== 'PENDING') {
      return { kind: 'skipped', reason: `Amounts can only be edited while the order is PENDING (this order is ${o.status})` };
    }
    if (c.deliveryCharge !== undefined && !sameMoney(c.deliveryCharge, o.deliveryCharge)) fields.push('deliveryCharge');
    if (c.discountAmount !== undefined && !sameMoney(c.discountAmount, o.discountAmount)) fields.push('discountAmount');
  }
  return fields.length ? { kind: 'eligible', fields } : { kind: 'unchanged' };
}

// ------------------------------------------------------------------------------------------------------------- export
export const EXPORT_COLUMNS = [
  'operation', 'platform', 'platform_order_id', 'order_number',
  'customer_name', 'customer_phone', 'customer_email', 'shipping_address',
  'sku', 'variation', 'quantity', 'unit_price',
  'discount', 'delivery_charge', 'platform_fee', 'order_total',
  'payment_method', 'payment_status', 'status', 'delete_reason',
] as const;

export interface ExportOrder {
  orderNumber: string;
  status: string;
  paymentStatus: string;
  customerName?: string | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  shippingAddress?: string | null;
  discountAmount?: unknown;
  deliveryCharge?: unknown;
  platformFee?: unknown;
  total?: unknown;
  paymentMethodSnapshot?: string | null;
  identity: { platformName: string; platformOrderId: string };
  items: Array<{ skuSnapshot?: string | null; quantity: number; unitPrice: unknown }>;
}

const money = (v: unknown): string => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n.toFixed(2) : '';
};

/**
 * One row per item, in the exact shape of the 11EF bulk-CSV template (operation UPDATE), so an exported file can be edited and
 * imported back. Order-level cells repeat on every row of the order, as the importer expects. The caller writes the rows with
 * the importer's own toCsv(..., guard = true), which neutralises spreadsheet formulas in customer-entered text.
 */
export function orderToExportRows(o: ExportOrder): Array<Record<(typeof EXPORT_COLUMNS)[number], string>> {
  const base = {
    operation: 'UPDATE',
    platform: o.identity.platformName,
    platform_order_id: o.identity.platformOrderId,
    order_number: o.orderNumber,
    customer_name: o.customerName ?? '',
    customer_phone: o.customerPhone ?? '',
    customer_email: o.customerEmail ?? '',
    shipping_address: o.shippingAddress ?? '',
    discount: money(o.discountAmount),
    delivery_charge: money(o.deliveryCharge),
    platform_fee: money(o.platformFee),
    order_total: money(o.total),
    payment_method: o.paymentMethodSnapshot ?? '',
    payment_status: o.paymentStatus,
    status: o.status,
    delete_reason: '',
    variation: '',
  };
  const items = o.items.length ? o.items : [null];
  return items.map((it) => ({
    ...base,
    sku: it?.skuSnapshot ?? '',
    quantity: it ? String(it.quantity) : '',
    unit_price: it ? money(it.unitPrice) : '',
  }));
}

export function exportFileName(now: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `cartstacks-scale-orders-${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}-${p(now.getUTCHours())}${p(now.getUTCMinutes())}.csv`;
}
