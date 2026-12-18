import { importCents, importFinancialProblems } from '../import/order-import-financial.util';
import { importSkuKey } from '../import/order-import-sku.util';

/**
 * PHASE 11EB - pure rules for the order CRUD APIs (no Nest / Prisma imports, so they run under plain Node and in
 * `npm run test:pure`).
 *
 * Two kinds of order live in the `orders` table and each has its own API surface:
 *   WEBSITE      storefront checkout and staff-entered manual orders. Stock, coupon and payment workflows apply.
 *   THIRD_PARTY  orders that were placed on another platform (CSV import or the API in this phase). They NEVER move
 *                Bikubuy stock, never redeem a coupon, and keep the source's own figures.
 * An endpoint of one kind must never read or change an order of the other kind (`assertOrderKind`).
 */

export type OrderKind = 'WEBSITE' | 'THIRD_PARTY';

export interface KindSource {
  importSource?: string | null;
  creationChannel?: string | null;
}

/** Channels that mark an order as third-party even if `importSource` were ever missing. */
export const THIRD_PARTY_CHANNELS = ['CSV_IMPORT', 'THIRD_PARTY'] as const;

/** Single definition of "is this a third-party order" (same markers isStockNeutralOrder uses). */
export function classifyOrderKind(o: KindSource | null | undefined): OrderKind {
  if (!o) return 'WEBSITE';
  if (o.importSource) return 'THIRD_PARTY';
  if (o.creationChannel && (THIRD_PARTY_CHANNELS as readonly string[]).includes(o.creationChannel)) return 'THIRD_PARTY';
  return 'WEBSITE';
}

/**
 * Prisma `where` fragments for the two kinds. WEBSITE is written with an explicit NULL branch because
 * `creationChannel NOT IN (...)` is never true for a NULL column (every order created before 11CA has NULL).
 */
export function orderKindWhere(kind: OrderKind): Record<string, unknown> {
  if (kind === 'THIRD_PARTY') {
    return {
      OR: [{ importSource: { not: null } }, { creationChannel: { in: [...THIRD_PARTY_CHANNELS] } }],
    };
  }
  return {
    importSource: null,
    OR: [{ creationChannel: null }, { creationChannel: { notIn: [...THIRD_PARTY_CHANNELS] } }],
  };
}

/** Message used when an endpoint of one kind is pointed at an order of the other kind. */
export function orderKindMismatchMessage(actual: OrderKind, expected: OrderKind): string {
  return expected === 'WEBSITE'
    ? 'This is a third-party order. Use /orders/third-party/:id for it.'
    : actual === 'WEBSITE'
      ? 'This is a website order. Use /orders/website/:id for it.'
      : 'Order kind mismatch.';
}

// ---------------------------------------------------------------------------------------------------------------
// Field rules (mirror the generic CSV adapter so an order means the same thing whichever way it came in)
// ---------------------------------------------------------------------------------------------------------------

export const SOURCE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{1,58}[A-Za-z0-9]$/;
export const PHONE_RE = /^\+?[0-9][0-9 -]{5,18}[0-9]$/;
export const PHONE_MIN_DIGITS = 7;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
export const MAX_ORDER_LINES = 50;
export const MAX_LINE_QUANTITY = 100_000;
export const MAX_BULK_ORDERS = 100;
export const THIRD_PARTY_PLATFORMS = ['FACEBOOK', 'INSTAGRAM', 'WHATSAPP', 'TIKTOK', 'WEBSITE', 'OTHER'] as const;

export const ADDRESS_SNAPSHOT_FIELDS = ['division', 'district', 'area', 'postcode', 'landmark'] as const;
const ADDRESS_FIELD_MAX = 100;

export interface CrudLineInput {
  productVariationId?: string | null;
  sku?: string | null;
  quantity?: unknown;
  unitPrice?: unknown;
}

export interface CustomerInput {
  customerName?: unknown;
  customerPhone?: unknown;
  customerEmail?: unknown;
  shippingAddress?: unknown;
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Problems with the customer / address fields that are present. `requireAll` for create. Fixed texts, no customer data. */
export function customerProblems(input: CustomerInput, requireAll: boolean): string[] {
  const p: string[] = [];
  const present = (k: keyof CustomerInput) => input[k] !== undefined && input[k] !== null;
  if (requireAll || present('customerName')) {
    const n = str(input.customerName);
    if (!n) p.push('customerName is required');
    else if (n.length > 120) p.push('customerName is longer than 120 characters');
  }
  if (requireAll || present('customerPhone')) {
    const ph = str(input.customerPhone);
    if (!PHONE_RE.test(ph) || ph.replace(/\D/g, '').length < PHONE_MIN_DIGITS) p.push('customerPhone is not a valid phone number');
  }
  if (present('customerEmail') && str(input.customerEmail) !== '') {
    const e = str(input.customerEmail);
    if (!EMAIL_RE.test(e) || e.length > 200) p.push('customerEmail is not a valid email address');
  }
  if (requireAll || present('shippingAddress')) {
    const a = str(input.shippingAddress);
    if (a.length < 5) p.push('shippingAddress is too short');
    else if (a.length > 500) p.push('shippingAddress is longer than 500 characters');
  }
  return p;
}

/** Structured address copy: only the known keys, trimmed, empty values dropped. null when nothing real is left. */
export function buildAddressSnapshot(input: unknown): Record<string, string> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out: Record<string, string> = {};
  for (const k of ADDRESS_SNAPSHOT_FIELDS) {
    const v = str((input as Record<string, unknown>)[k]);
    if (v) out[k] = v.slice(0, ADDRESS_FIELD_MAX);
  }
  return Object.keys(out).length ? out : null;
}

export function addressSnapshotProblems(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (typeof input !== 'object' || Array.isArray(input)) return ['shippingAddressSnapshot must be an object'];
  const p: string[] = [];
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (!(ADDRESS_SNAPSHOT_FIELDS as readonly string[]).includes(k)) p.push(`shippingAddressSnapshot.${k} is not a supported field`);
    else if (v !== undefined && v !== null && typeof v !== 'string') p.push(`shippingAddressSnapshot.${k} must be text`);
    else if (typeof v === 'string' && v.trim().length > ADDRESS_FIELD_MAX) p.push(`shippingAddressSnapshot.${k} is longer than ${ADDRESS_FIELD_MAX} characters`);
  }
  return p;
}

export function externalOrderIdProblem(v: unknown): string | null {
  const id = str(v);
  if (!id) return 'externalOrderId is required';
  if (id.length > 120) return 'externalOrderId is longer than 120 characters';
  if (CONTROL_CHARS_RE.test(id)) return 'externalOrderId must not contain line breaks or control characters';
  return null;
}

export function sourceNameProblem(v: unknown): string | null {
  return SOURCE_NAME_RE.test(str(v)) ? null : 'sourceName must be 3-60 characters: letters, numbers, space, . _ -';
}

// ---------------------------------------------------------------------------------------------------------------
// Lines and money
// ---------------------------------------------------------------------------------------------------------------

/** Each line names its variation by id OR by SKU (exactly one); quantity and unit price must be storable. */
export function lineProblems(lines: CrudLineInput[] | undefined | null): string[] {
  if (!Array.isArray(lines) || lines.length === 0) return ['Order has no item lines'];
  const p: string[] = [];
  if (lines.length > MAX_ORDER_LINES) p.push(`An order can have at most ${MAX_ORDER_LINES} lines`);
  const seen = new Set<string>();
  for (const l of lines) {
    const id = str(l?.productVariationId);
    const sku = str(l?.sku);
    if ((id && sku) || (!id && !sku)) {
      p.push('each line needs exactly one of productVariationId or sku');
      continue;
    }
    const key = id ? `v:${id}` : `s:${importSkuKey(sku)}`;
    if (seen.has(key)) p.push('the same variation appears more than once; combine the quantities');
    seen.add(key);
    const q = l?.quantity;
    if (typeof q !== 'number' || !Number.isInteger(q) || q < 1 || q > MAX_LINE_QUANTITY) {
      p.push(`a line quantity must be a whole number from 1 to ${MAX_LINE_QUANTITY}`);
    }
    if (importCents(l?.unitPrice) === null) p.push('a line unitPrice is not a valid amount');
  }
  return [...new Set(p)];
}

export interface Totals {
  subtotal: number;
  discountAmount: number;
  deliveryCharge: number;
  total: number;
}

/**
 * Totals are derived on the server (exact integer cents): subtotal = sum of qty * unitPrice,
 * total = subtotal - discount + delivery. A client-declared total is only a cross-check and is rejected when it
 * disagrees. Returns problems instead of throwing so callers can report them all.
 */
export function computeTotals(
  lines: Array<{ quantity: number; unitPrice: number }>,
  discountAmount: number | undefined,
  deliveryCharge: number | undefined,
  declaredTotal?: number | null,
  // 11EF: the customer-paid platform fee already stored on the order (0 for every order that has none, which is every order
  // created before the CSV bulk module). It is part of the total (total = subtotal - discount + delivery + platformFee), so an
  // edit of items / discount / delivery must carry it forward instead of silently dropping it from the total.
  platformFee = 0,
): { totals: Totals | null; problems: string[] } {
  const discount = discountAmount ?? 0;
  const delivery = deliveryCharge ?? 0;
  let subCents = 0;
  for (const l of lines) {
    const u = importCents(l.unitPrice);
    if (u === null || !Number.isInteger(l.quantity)) return { totals: null, problems: ['an item line is not valid'] };
    subCents += u * l.quantity;
  }
  const d = importCents(discount);
  const dl = importCents(delivery);
  if (d === null) return { totals: null, problems: ['discountAmount is not a valid amount'] };
  if (dl === null) return { totals: null, problems: ['deliveryCharge is not a valid amount'] };
  const fee = importCents(platformFee);
  if (fee === null) return { totals: null, problems: ['platformFee is not a valid amount'] };
  const totalCents = subCents - d + dl + fee;
  const totals: Totals = {
    subtotal: subCents / 100,
    discountAmount: d / 100,
    deliveryCharge: dl / 100,
    total: totalCents / 100,
  };
  // the same invariants the importer enforces where it writes an order (DECIMAL(12,2) limits, discount <= subtotal ...).
  // The financial check knows no platform fee, so it is given the total WITHOUT the fee; the stored total includes it.
  const problems = importFinancialProblems({
    lines: lines.map((l) => ({ sku: '', quantity: l.quantity, unitPrice: l.unitPrice })),
    ...totals,
    total: (subCents - d + dl) / 100,
  });
  if (totalCents > 999_999_999_999) problems.push('total is too large to store');
  if (declaredTotal !== undefined && declaredTotal !== null) {
    const dc = importCents(declaredTotal);
    if (dc === null) problems.push('total is not a valid amount');
    else if (dc !== totalCents) {
      problems.push(fee === 0 ? 'total must equal subtotal - discountAmount + deliveryCharge' : 'total must equal subtotal - discountAmount + deliveryCharge + platformFee');
    }
  }
  return { totals: problems.length ? null : totals, problems: [...new Set(problems)] };
}

// ---------------------------------------------------------------------------------------------------------------
// Edit eligibility of a third-party order
// ---------------------------------------------------------------------------------------------------------------

/** Statuses in which the recorded lines / figures of a third-party order may still be corrected. */
export const THIRD_PARTY_EDITABLE_STATUSES = ['PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP'] as const;

export interface EditableOrderState {
  status: string;
  paymentStatus: string;
  hasInvoice: boolean;
  paymentCount: number;
}

/**
 * null = the lines / money of the order may be edited, otherwise the reason (safe fixed text).
 * 00G: `superAdminOverrideWindow` (decided by OrdersService.superAdminEditWindowOpen, never by the caller's say-so) lifts ONLY the
 * issued-invoice rule, because an order moved to Processing by the Super Admin override may carry the invoice it was confirmed
 * with. The status rule and the payment rule below still apply, and the invoice itself is never rewritten.
 */
export function thirdPartyMoneyEditBlocker(o: EditableOrderState, opts: { superAdminOverrideWindow?: boolean } = {}): string | null {
  if (!(THIRD_PARTY_EDITABLE_STATUSES as readonly string[]).includes(o.status)) {
    return `Items and amounts can only be edited while the order is ${THIRD_PARTY_EDITABLE_STATUSES.join(' / ')} (this order is ${o.status})`;
  }
  if (o.hasInvoice && !opts.superAdminOverrideWindow) return 'An invoice has already been issued for this order; items and amounts can no longer be edited';
  if (o.paymentStatus !== 'UNPAID' || o.paymentCount > 0) {
    return 'A payment is already recorded for this order; items and amounts can no longer be edited';
  }
  return null;
}

/** Which price-override fields a request touches; each needs the separate orders.edit_pricing permission. */
export function pricingFieldsTouched(patch: {
  items?: Array<{ unitPrice?: unknown }>;
  discountAmount?: unknown;
  deliveryCharge?: unknown;
}): string[] {
  const out: string[] = [];
  if (patch.items !== undefined) out.push('items');
  if (patch.discountAmount !== undefined) out.push('discountAmount');
  if (patch.deliveryCharge !== undefined) out.push('deliveryCharge');
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Whole-request validation
// ---------------------------------------------------------------------------------------------------------------

export interface ThirdPartyCreateInput extends CustomerInput {
  sourcePlatform?: string | null;
  sourceName?: unknown;
  sourceUrl?: string | null;
  externalOrderId?: unknown;
  shippingAddressSnapshot?: unknown;
  items?: CrudLineInput[];
  discountAmount?: number;
  deliveryCharge?: number;
  platformFee?: number;
  total?: number | null;
  paymentMethod?: string | null;
  externalStatus?: string | null;
  externalPaymentStatus?: string | null;
}

export interface NormalizedThirdPartyOrder {
  sourceName: string;
  sourcePlatform: string;
  sourceUrl: string | null;
  externalOrderId: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  shippingAddress: string;
  shippingAddressSnapshot: Record<string, string> | null;
  lines: Array<{ productVariationId: string | null; sku: string | null; quantity: number; unitPrice: number }>;
  totals: Totals;
  platformFee: number;
  paymentMethod: string | null;
  externalStatus: string | null;
  externalPaymentStatus: string | null;
}

const clip = (v: unknown, n: number): string | null => {
  const t = str(v);
  return t === '' ? null : t.slice(0, n);
};

/** Validates and normalises one third-party order (create). Never throws; `value` is set only when `problems` is empty. */
export function validateThirdPartyCreate(input: ThirdPartyCreateInput): {
  problems: string[];
  value?: NormalizedThirdPartyOrder;
} {
  const problems: string[] = [];
  const nameProblem = sourceNameProblem(input.sourceName);
  if (nameProblem) problems.push(nameProblem);
  const idProblem = externalOrderIdProblem(input.externalOrderId);
  if (idProblem) problems.push(idProblem);
  const platform = input.sourcePlatform ?? 'OTHER';
  if (!(THIRD_PARTY_PLATFORMS as readonly string[]).includes(platform)) {
    problems.push('sourcePlatform must be one of ' + THIRD_PARTY_PLATFORMS.join(', ') + ' (the website channel is reserved for website orders)');
  }
  problems.push(...customerProblems(input, true));
  problems.push(...addressSnapshotProblems(input.shippingAddressSnapshot));
  problems.push(...lineProblems(input.items));
  let totals: Totals | null = null;
  if (!problems.length) {
    const r = computeTotals(
      (input.items ?? []).map((l) => ({ quantity: l.quantity as number, unitPrice: l.unitPrice as number })),
      input.discountAmount,
      input.deliveryCharge,
      input.total,
      input.platformFee ?? 0,
    );
    problems.push(...r.problems);
    totals = r.totals;
  }
  if (problems.length || !totals) return { problems: [...new Set(problems)] };
  return {
    problems: [],
    value: {
      sourceName: str(input.sourceName),
      sourcePlatform: platform,
      sourceUrl: clip(input.sourceUrl, 500),
      externalOrderId: str(input.externalOrderId),
      customerName: str(input.customerName),
      customerPhone: str(input.customerPhone),
      customerEmail: clip(input.customerEmail, 200),
      shippingAddress: str(input.shippingAddress),
      shippingAddressSnapshot: buildAddressSnapshot(input.shippingAddressSnapshot),
      lines: (input.items ?? []).map((l) => ({
        productVariationId: str(l.productVariationId) || null,
        sku: str(l.sku) || null,
        quantity: l.quantity as number,
        unitPrice: l.unitPrice as number,
      })),
      totals,
      platformFee: input.platformFee ?? 0,
      paymentMethod: clip(input.paymentMethod, 40),
      externalStatus: clip(input.externalStatus, 60),
      externalPaymentStatus: clip(input.externalPaymentStatus, 60),
    },
  };
}

/** Non-money fields of a third-party edit. Money (items / discount / delivery) is validated against the current order. */
export function validateThirdPartyPatchFields(patch: ThirdPartyCreateInput): string[] {
  const p: string[] = [];
  p.push(...customerProblems(patch, false));
  p.push(...addressSnapshotProblems(patch.shippingAddressSnapshot));
  if (patch.sourcePlatform !== undefined && patch.sourcePlatform !== null) {
    if (!(THIRD_PARTY_PLATFORMS as readonly string[]).includes(patch.sourcePlatform)) {
      p.push('sourcePlatform must be one of ' + THIRD_PARTY_PLATFORMS.join(', ') + ' (the website channel is reserved for website orders)');
    }
  }
  if (patch.items !== undefined) p.push(...lineProblems(patch.items));
  return [...new Set(p)];
}

/** Fields that identify a third-party order or tie it to Bikubuy state; a request that carries one is rejected. */
export const THIRD_PARTY_IMMUTABLE_FIELDS = [
  'sourceName', 'importSource', 'externalOrderId', 'creationChannel', 'customerId', 'createdById',
  'status', 'paymentStatus', 'orderNumber', 'storeId', 'id', 'subtotal', 'platformFee',
] as const;

export function immutableFieldsPresent(body: Record<string, unknown> | null | undefined): string[] {
  if (!body) return [];
  return THIRD_PARTY_IMMUTABLE_FIELDS.filter((k) => body[k] !== undefined);
}

export const ORDER_STATUS_VALUES = [
  'PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY',
] as const;
export const PAYMENT_STATUS_VALUES = ['UNPAID', 'PAID', 'PARTIALLY_PAID', 'REFUNDED', 'FAILED'] as const;

/** Structural equality of two JSON values (used to skip a no-op address-snapshot write). */
export function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}
