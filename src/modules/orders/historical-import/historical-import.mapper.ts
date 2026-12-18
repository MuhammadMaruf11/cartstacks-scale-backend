/**
 * PHASE 08A — maps ONE legacy order slice to a normalised historical order, or to row-level errors.
 *
 * PURE (no Nest / Prisma imports). Nothing here touches a database; product / customer resolution happens later against
 * live data (historical-import.writer.ts) and preview.
 *
 * Principles
 *   - Legacy facts are carried, never recomputed: amounts, dates, references and the legacy status words are stored as the
 *     source recorded them. Amounts that do not reconcile are ERRORS (never silently "fixed").
 *   - Missing customer / address / product data is a WARNING, not an error: the order is history and must survive.
 *   - Error messages never contain customer data (names, phones, e-mails, addresses).
 */
import { createHash } from 'node:crypto';
import { historicalExternalId } from '../order-historical.util';
import {
  DEFAULT_PAYMENT_STATUS_MAP,
  DEFAULT_STATUS_MAP,
  HISTORICAL_MIN_YEAR,
  historicalLimits,
  importSourceFor,
  lookupOwn,
  normalizeWord,
} from './historical-import.options';
import type { HistoricalImportOptions, HistoricalLimits, OrderStatusName, PaymentStatusName } from './historical-import.options';
import { getField, idString } from './historical-import.dataset';
import type { LegacyRecord, LegacySlice } from './historical-import.dataset';

export const MAX_MONEY_CENTS = 999_999_999_999; // DECIMAL(12,2)
const MAX_QTY = 1_000_000;
const MANUAL_ORDER_NUMBER_RE = /^[A-Za-z0-9][A-Za-z0-9._/#:+-]{0,63}$/; // same allow-list as numbering/order-number.util.ts
const PLACEHOLDER_NAME = 'Legacy customer';

export interface HistoricalWarning { code: string; message: string }

export interface HistoricalLine {
  /** The SKU as the legacy system recorded it (stored as the order line's SKU snapshot). */
  legacySku: string | null;
  legacyProductId: string | null;
  legacyVariationId: string | null;
  /** SKU spellings to try, best first (item SKU, variation table SKU, product table SKU, productMap target). */
  skuCandidates: string[];
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  variationLabel: string | null;
}
export interface HistoricalPayment {
  legacyId: string | null;
  /** null only when the ledger is not being recorded and the data has no method */
  method: string | null;
  amount: number;
  status: PaymentStatusName;
  paidAt: string | null;
  txnRef: string | null;
}
export interface HistoricalShipping {
  courierName: string | null;
  consignmentId: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  courierStatus: string | null;
}
export interface HistoricalOrder {
  legacyOrderId: string;
  legacyOrderNumber: string | null;
  orderNumber: string;
  externalOrderNumber: string | null;
  importSource: string;
  sourceName: string;
  createdAt: string;
  updatedAt: string;
  status: OrderStatusName;
  paymentStatus: PaymentStatusName;
  legacyStatus: string;
  legacyPaymentStatus: string | null;
  customer: { legacyId: string | null; name: string; phone: string; email: string | null };
  shippingAddress: string;
  shippingAddressSnapshot: Record<string, string> | null;
  subtotal: number;
  discountAmount: number;
  deliveryCharge: number;
  platformFee: number;
  total: number;
  couponCode: string | null;
  paymentMethod: string | null;
  deliveryZoneName: string | null;
  lines: HistoricalLine[];
  payments: HistoricalPayment[];
  shipping: HistoricalShipping | null;
  policy: Pick<HistoricalImportOptions, 'linkCustomers' | 'recordPayments' | 'unmatchedProducts' | 'sourceKey'>;
  /** What commit will do with this order's payment data: DISABLED (option off), NO_PAYMENT_DATA (option on, none in the upload) or WILL_RECORD. */
  paymentLedger: 'DISABLED' | 'NO_PAYMENT_DATA' | 'WILL_RECORD';
  warnings: HistoricalWarning[];
}

export type MapResult = { ok: true; order: HistoricalOrder } | { ok: false; errors: string[]; legacyOrderId: string | null };

// ------------------------------------------------------------------------------------------------ scalar parsers

/** Integer cents from a number or a plain money string ("1,250.50", "৳ 99", "BDT 10"). undefined = absent. null = present but invalid. */
export function parseMoneyCents(v: unknown): number | null | undefined {
  if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return undefined;
  let n: number;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string') {
    const t = v.trim().replace(/^(৳|bdt|tk\.?|taka)\s*/i, '').replace(/\s+/g, '');
    if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) n = Number(t.replace(/,/g, ''));
    else if (/^\d+(\.\d+)?$/.test(t)) n = Number(t);
    else return null;
  } else return null;
  if (!Number.isFinite(n) || n < 0) return null;
  const scaled = n * 100;
  const cents = Math.round(scaled);
  if (Math.abs(scaled - cents) > 1e-6) return null; // a third decimal
  return cents > MAX_MONEY_CENTS ? null : cents;
}

/** Legacy timestamp -> Date. Zone-less text uses utcOffset. Ambiguous formats (dd/mm/yyyy) and zero dates are rejected. */
export function parseLegacyDate(v: unknown, utcOffset: string): Date | null {
  if (v === undefined || v === null) return null;
  let d: Date | null = null;
  if (typeof v === 'number' && Number.isFinite(v)) {
    d = new Date(v < 1e11 ? v * 1000 : v);
  } else if (typeof v === 'string') {
    const t = v.trim();
    if (/^0{4}-0{2}-0{2}/.test(t)) return null; // MySQL zero date
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
    const local = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?$/.exec(t);
    const zoned = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?\s*(Z|[+-]\d{2}:?\d{2})$/i.exec(t);
    const calendarOk = (y: string, mo: string, da: string) => {
      const c = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(da)));
      return c.getUTCFullYear() === Number(y) && c.getUTCMonth() === Number(mo) - 1 && c.getUTCDate() === Number(da);
    };
    if (dateOnly) { if (!calendarOk(dateOnly[1], dateOnly[2], dateOnly[3])) return null; d = new Date(`${t}T00:00:00${utcOffset}`); }
    else if (local) { if (!calendarOk(local[1], local[2], local[3]) || Number(local[4]) > 23 || Number(local[5]) > 59 || Number(local[6] ?? 0) > 59) return null; d = new Date(`${local[1]}-${local[2]}-${local[3]}T${local[4]}:${local[5]}:${local[6] ?? '00'}${local[7] ? local[7].slice(0, 4) : ''}${utcOffset}`); }
    else if (zoned) { if (!calendarOk(t.slice(0, 4), t.slice(5, 7), t.slice(8, 10))) return null; d = new Date(t.replace(' ', 'T').replace(/\s+(?=Z|[+-])/i, '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2')); }
    else if (/^\d{10}$|^\d{13}$/.test(t)) d = new Date(t.length === 10 ? Number(t) * 1000 : Number(t));
    else return null;
  }
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

const clip = (v: unknown, n: number): string | null => {
  if (v === undefined || v === null) return null;
  const t = (typeof v === 'object' ? '' : String(v)).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return t === '' ? null : t.slice(0, n);
};
const cents = (c: number) => c / 100;

/** The CartStacks Scale order number for a legacy order: `<PREFIX>-<legacy number or id>`, sanitised to the allowed character set. */
export function historicalOrderNumber(prefix: string, legacyNumberOrId: string): { orderNumber: string; sanitized: boolean } {
  const cleaned = legacyNumberOrId.trim().replace(/[^A-Za-z0-9._/#:+-]+/g, '-').replace(/^-+|-+$/g, '');
  const base = `${prefix}-${cleaned || 'X'}`;
  let candidate = base;
  if (candidate.length > 64) {
    // too long: keep the readable head and a stable digest of the full text so two long numbers can never collide
    const digest = createHash('sha256').update(legacyNumberOrId).digest('hex').slice(0, 10);
    candidate = `${base.slice(0, 53)}-${digest}`;
  }
  return { orderNumber: candidate, sanitized: candidate !== `${prefix}-${legacyNumberOrId.trim()}` };
}

// ------------------------------------------------------------------------------------------------ mapping

export function mapHistoricalOrder(slice: LegacySlice, options: HistoricalImportOptions, now: Date, limits: HistoricalLimits = historicalLimits()): MapResult {
  const errors: string[] = [];
  const warnings: HistoricalWarning[] = [];
  const warn = (code: string, message: string) => { if (!warnings.some((w) => w.code === code && w.message === message)) warnings.push({ code, message }); };
  const o = slice.order;
  const f = (logical: string) => getField(o, options, 'orders', logical);

  // ---- identity -------------------------------------------------------------------------------
  const legacyOrderId = idString(f('id'));
  if (legacyOrderId === null) return { ok: false, errors: ['Order has no usable legacy id (check the "id" column mapping)'], legacyOrderId: null };
  if (legacyOrderId.length > 120) return { ok: false, errors: ['Legacy order id is longer than 120 characters'], legacyOrderId: legacyOrderId.slice(0, 120) };
  // resource protection: one order's slice (it is stored twice, raw and normalised) and its payment rows are bounded
  if (JSON.stringify(slice).length > limits.maxOrderBytes) return { ok: false, errors: [`Order record is larger than ${Math.round(limits.maxOrderBytes / 1024)} KB`], legacyOrderId };
  if (slice.payments.length > 50) return { ok: false, errors: ['Order has more than 50 payment records'], legacyOrderId };
  const legacyOrderNumber = clip(idString(f('number')) ?? undefined, 120);
  const numberSource = legacyOrderNumber ?? legacyOrderId;
  const num = historicalOrderNumber(options.orderNumberPrefix, numberSource);
  if (!MANUAL_ORDER_NUMBER_RE.test(num.orderNumber)) errors.push('Order number could not be built from the legacy number');
  if (num.sanitized) warn('ORDER_NUMBER_ADJUSTED', 'The legacy order number contained characters that are not allowed in a CartStacks Scale order number; they were replaced. The original is kept as the external order number');

  // ---- dates ----------------------------------------------------------------------------------
  const rawCreated = f('createdAt');
  let createdAt: Date | null = null;
  if (rawCreated === undefined) errors.push('Order date is missing (check the "createdAt" column mapping)');
  else {
    createdAt = parseLegacyDate(rawCreated, options.utcOffset);
    if (!createdAt) errors.push('Order date is not a recognised date (use ISO format, e.g. 2023-04-18 14:30:00)');
    else if (createdAt.getUTCFullYear() < HISTORICAL_MIN_YEAR) errors.push(`Order date is before ${HISTORICAL_MIN_YEAR}`);
    else if (createdAt.getTime() > now.getTime() + 5 * 60 * 1000) errors.push('Order date is in the future');
  }
  let updatedAt: Date | null = null;
  const rawUpdated = f('updatedAt');
  if (rawUpdated !== undefined && createdAt) {
    const u = parseLegacyDate(rawUpdated, options.utcOffset);
    if (u && u.getTime() >= createdAt.getTime() && u.getTime() <= now.getTime() + 5 * 60 * 1000) updatedAt = u;
    else warn('UPDATED_AT_IGNORED', 'The legacy "updated" date is invalid or earlier than the order date; the order date is used');
  }

  // ---- statuses -------------------------------------------------------------------------------
  const legacyStatusRaw = clip(f('status') as unknown, 60);
  let status: OrderStatusName | null = null;
  if (legacyStatusRaw === null) errors.push('Order status is missing (check the "status" column mapping)');
  else {
    const key = normalizeWord(legacyStatusRaw);
    status = lookupOwn(options.statusMap, key) ?? lookupOwn(DEFAULT_STATUS_MAP, key) ?? null;
    if (!status) errors.push(`Order status "${legacyStatusRaw.slice(0, 40)}" is not mapped to a CartStacks Scale status; add it to statusMap`);
  }
  const legacyPaymentStatus = clip(f('paymentStatus') as unknown, 60);
  let paymentStatus: PaymentStatusName | null = null;
  if (legacyPaymentStatus !== null) {
    const key = normalizeWord(legacyPaymentStatus);
    paymentStatus = lookupOwn(options.paymentStatusMap, key) ?? lookupOwn(DEFAULT_PAYMENT_STATUS_MAP, key) ?? null;
    if (!paymentStatus) errors.push(`Payment status "${legacyPaymentStatus.slice(0, 40)}" is not mapped; add it to paymentStatusMap`);
  }

  // ---- money ----------------------------------------------------------------------------------
  const money = (logical: string, label: string): number | undefined => {
    const c = parseMoneyCents(f(logical));
    if (c === null) { errors.push(`${label} is not a valid amount`); return undefined; }
    return c;
  };
  const subtotalIn = money('subtotal', 'Subtotal');
  const discountIn = money('discount', 'Discount');
  const shippingIn = money('shipping', 'Shipping charge');
  const feeIn = money('fee', 'Fee');
  const totalIn = money('total', 'Total');

  // ---- lines ----------------------------------------------------------------------------------
  const lines: HistoricalLine[] = [];
  if (slice.items.length === 0) errors.push('Order has no item lines');
  else if (slice.items.length > limits.maxLinesPerOrder) errors.push(`Order has more than ${limits.maxLinesPerOrder} item lines`);
  else {
    slice.items.forEach((it, idx) => {
      const n = idx + 1;
      const qRaw = getField(it, options, 'items', 'quantity');
      const q = typeof qRaw === 'number' ? qRaw : typeof qRaw === 'string' && /^\d+(\.0+)?$/.test(qRaw.trim()) ? Number(qRaw) : NaN;
      if (!Number.isInteger(q) || q < 1 || q > MAX_QTY) { errors.push(`Line ${n}: quantity must be a whole number of at least 1`); return; }
      const unitC = parseMoneyCents(getField(it, options, 'items', 'unitPrice'));
      const lineC = parseMoneyCents(getField(it, options, 'items', 'lineTotal'));
      if (unitC === null) { errors.push(`Line ${n}: price is not a valid amount`); return; }
      if (lineC === null) { errors.push(`Line ${n}: line total is not a valid amount`); return; }
      let unit = unitC;
      if (unit === undefined) {
        if (lineC === undefined) { errors.push(`Line ${n}: price is missing`); return; }
        if (lineC % q !== 0) { errors.push(`Line ${n}: price is missing and the line total does not divide evenly by the quantity`); return; }
        unit = lineC / q;
      }
      const computed = unit * q;
      if (computed > MAX_MONEY_CENTS) { errors.push(`Line ${n}: line total is too large`); return; }
      if (lineC !== undefined && lineC !== computed) { errors.push(`Line ${n}: line total does not equal price × quantity`); return; }

      const legacyProductId = idString(getField(it, options, 'items', 'productId'));
      const legacyVariationId = idString(getField(it, options, 'items', 'variationId'));
      const product = legacyProductId !== null ? slice.products[legacyProductId] : undefined;
      const variation = legacyVariationId !== null ? slice.variations[legacyVariationId] : undefined;
      if (legacyProductId !== null && slice.tables.products && !product) warn('LEGACY_PRODUCT_DELETED', 'An item refers to a product that is not in the supplied products table (deleted in the legacy system)');
      if (legacyVariationId !== null && slice.tables.variations && !variation) warn('LEGACY_VARIATION_DELETED', 'An item refers to a variation that is not in the supplied variations table');

      const cands: string[] = [];
      const addCand = (v: unknown) => { const s = clip(typeof v === 'number' ? String(v) : v, 100); if (s && !cands.some((c) => c.toLowerCase() === s.toLowerCase())) cands.push(s); };
      addCand(getField(it, options, 'items', 'sku'));
      addCand(variation ? getField(variation, options, 'variations', 'sku') : undefined);
      addCand(product ? getField(product, options, 'products', 'sku') : undefined);
      const legacySku = cands[0] ?? null;
      for (const key of [legacyVariationId, legacyProductId, ...cands.slice()]) {
        const mapped = key ? lookupOwn(options.productMap, key.toLowerCase()) : undefined;
        if (mapped) { cands.unshift(mapped); break; }
      }
      const name = clip(getField(it, options, 'items', 'name') as unknown, 255) ?? clip(product ? getField(product, options, 'products', 'name') : undefined, 255) ?? clip(variation ? getField(variation, options, 'variations', 'name') : undefined, 255);
      if (!name) warn('LINE_NAME_MISSING', 'An item has no product name; "Legacy item" is shown');
      const labelRaw = getField(it, options, 'items', 'variationLabel');
      lines.push({
        legacySku, legacyProductId, legacyVariationId, skuCandidates: cands,
        name: name ?? 'Legacy item', quantity: q, unitPrice: cents(unit), lineTotal: cents(computed),
        variationLabel: typeof labelRaw === 'string' || typeof labelRaw === 'number' ? clip(labelRaw, 255) : null,
      });
    });
  }

  // ---- reconcile (strict) --------------------------------------------------------------------
  let subtotalC = 0, discountC = 0, shippingC = 0, feeC = 0, totalC = 0;
  if (lines.length > 0 && lines.length === slice.items.length) {
    const lineSum = lines.reduce((s, l) => s + Math.round(l.lineTotal * 100), 0);
    subtotalC = subtotalIn ?? lineSum;
    if (subtotalIn !== undefined && subtotalIn !== lineSum) errors.push(`Subtotal (${cents(subtotalIn).toFixed(2)}) does not equal the sum of the item lines (${cents(lineSum).toFixed(2)})`);
    if (subtotalIn === undefined) warn('SUBTOTAL_COMPUTED', 'The legacy subtotal is missing; it is the sum of the item lines');
    discountC = discountIn ?? 0;
    shippingC = shippingIn ?? 0;
    feeC = feeIn ?? 0;
    if (discountC > subtotalC) errors.push('Discount is greater than the subtotal');
    const expected = subtotalC - discountC + shippingC + feeC;
    if (totalIn === undefined) { totalC = expected; warn('TOTAL_COMPUTED', 'The legacy total is missing; it is subtotal - discount + shipping + fee'); }
    else {
      totalC = totalIn;
      if (totalIn !== expected) errors.push(`Total (${cents(totalIn).toFixed(2)}) does not equal subtotal - discount + shipping + fee (${cents(expected).toFixed(2)}). Legacy tax or other charges are not supported by this import`);
    }
    if (totalC > MAX_MONEY_CENTS) errors.push('Total is too large');
  }

  // ---- customer (never an error: history must survive deleted customers) ------------------------
  const legacyCustomerId = idString(f('customerId'));
  const c = slice.customer;
  if (legacyCustomerId !== null && slice.tables.customers && !c) warn('CUSTOMER_RECORD_NOT_FOUND', 'The order refers to a customer that is not in the supplied customers table (deleted in the legacy system); the details stored on the order are used');
  const cField = (logical: string) => (c ? getField(c, options, 'customers', logical) : undefined);
  let name = clip(f('customerName') as unknown, 200) ?? clip(cField('name'), 200);
  if (!name) { name = PLACEHOLDER_NAME; warn('CUSTOMER_NAME_MISSING', 'The order has no customer name; "Legacy customer" is stored'); }
  const shipPhone = clip(f('addressPhone') as unknown, 40);
  let phone = clip(f('customerPhone') as unknown, 40) ?? clip(cField('phone'), 40) ?? shipPhone;
  if (!phone) { phone = ''; warn('CUSTOMER_PHONE_MISSING', 'The order has no customer phone number'); }
  const emailRaw = clip(f('customerEmail') as unknown, 254) ?? clip(cField('email'), 254);
  let email: string | null = null;
  if (emailRaw) {
    if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(emailRaw)) email = emailRaw.toLowerCase();
    else warn('EMAIL_INVALID', 'The customer e-mail is not a valid address and was not stored');
  }

  // ---- address --------------------------------------------------------------------------------
  const a = slice.address;
  const aField = (orderLogical: string, addrLogical: string): string | null => {
    const fromAddr = a ? clip(getField(a, options, 'addresses', addrLogical) as unknown, 300) : null;
    const v = fromAddr ?? clip(f(orderLogical) as unknown, 300);
    return v;
  };
  // an order may carry the address as one object / string in its address column
  const rawLine1 = f('addressLine1');
  const line1 = a ? aField('addressLine1', 'line1') : typeof rawLine1 === 'object' ? null : clip(rawLine1, 300);
  const objAddr = rawLine1 && typeof rawLine1 === 'object' && !Array.isArray(rawLine1) ? (rawLine1 as LegacyRecord) : null;
  const snap: Record<string, string> = {};
  const put = (k: string, v: string | null) => { if (v) snap[k] = v; };
  put('line1', line1 ?? (objAddr ? clip(getField(objAddr, options, 'addresses', 'line1') as unknown, 300) : null));
  put('line2', aField('addressLine2', 'line2') ?? (objAddr ? clip(getField(objAddr, options, 'addresses', 'line2') as unknown, 300) : null));
  put('city', aField('addressCity', 'city') ?? (objAddr ? clip(getField(objAddr, options, 'addresses', 'city') as unknown, 120) : null));
  put('state', aField('addressState', 'state') ?? (objAddr ? clip(getField(objAddr, options, 'addresses', 'state') as unknown, 120) : null));
  put('area', aField('addressArea', 'area') ?? (objAddr ? clip(getField(objAddr, options, 'addresses', 'area') as unknown, 120) : null));
  put('postcode', aField('addressPostcode', 'postcode') ?? (objAddr ? clip(getField(objAddr, options, 'addresses', 'postcode') as unknown, 40) : null));
  put('country', aField('addressCountry', 'country') ?? (objAddr ? clip(getField(objAddr, options, 'addresses', 'country') as unknown, 80) : null));
  put('landmark', aField('addressLandmark', 'landmark'));
  if (legacyOrderId && f('shippingAddressId') !== undefined && slice.tables.addresses && !a) warn('LEGACY_ADDRESS_DELETED', 'The order refers to an address that is not in the supplied addresses table; the address columns on the order are used');
  const shippingAddress = ['line1', 'line2', 'area', 'city', 'state', 'postcode', 'country'].map((k) => snap[k]).filter(Boolean).join(', ').slice(0, 1000);
  if (!shippingAddress) warn('ADDRESS_MISSING', 'The order has no shipping address');

  // ---- payments --------------------------------------------------------------------------------
  const payments: HistoricalPayment[] = [];
  slice.payments.forEach((p, idx) => {
    const n = idx + 1;
    const amountC = parseMoneyCents(getField(p, options, 'payments', 'amount'));
    const stRaw = clip(getField(p, options, 'payments', 'status') as unknown, 60);
    const st = stRaw ? lookupOwn(options.paymentStatusMap, normalizeWord(stRaw)) ?? lookupOwn(DEFAULT_PAYMENT_STATUS_MAP, normalizeWord(stRaw)) ?? null : null;
    const bad = (m: string) => { if (options.recordPayments) errors.push(`Payment ${n}: ${m}`); else warn('PAYMENT_ROW_UNUSABLE', `A payment record could not be read (${m}); it is not kept`); };
    if (amountC === undefined || amountC === null) return bad('amount is missing or not valid');
    if (!st) return bad(stRaw ? `status "${stRaw.slice(0, 40)}" is not mapped` : 'status is missing');
    // NOTHING here is invented: a ledger record needs an explicit amount, status, date and method taken from the uploaded data.
    const paid = getField(p, options, 'payments', 'paidAt');
    const paidDate = paid === undefined ? null : parseLegacyDate(paid, options.utcOffset);
    const paidAt = paidDate && paidDate.getUTCFullYear() >= HISTORICAL_MIN_YEAR && paidDate.getTime() <= now.getTime() + 5 * 60 * 1000 ? paidDate : null;
    const method = clip(getField(p, options, 'payments', 'method') as unknown, 40) ?? clip(f('paymentMethod') as unknown, 40);
    if (options.recordPayments) {
      if (st !== 'PAID' && st !== 'REFUNDED' && st !== 'FAILED') return bad(`status ${st} cannot be recorded as a ledger entry (only PAID, REFUNDED or FAILED)`);
      if (!paidAt) return bad(paid === undefined ? 'payment date is missing' : 'payment date is not a valid date');
      if (!method) return bad('payment method is missing');
    } else if (paid !== undefined && !paidAt) warn('PAYMENT_DATE_INVALID', 'A payment date was not recognised and is ignored');
    payments.push({
      legacyId: idString(getField(p, options, 'payments', 'id')),
      method, amount: cents(amountC), status: st, paidAt: paidAt ? paidAt.toISOString() : null,
      txnRef: clip(getField(p, options, 'payments', 'txnRef') as unknown, 100),
    });
  });
  if (!paymentStatus) {
    if (payments.length) {
      const received = payments.filter((p) => p.status === 'PAID').reduce((s, p) => s + Math.round(p.amount * 100), 0);
      paymentStatus = received >= totalC && totalC > 0 ? 'PAID' : received > 0 ? 'PARTIALLY_PAID' : payments.every((p) => p.status === 'REFUNDED') ? 'REFUNDED' : 'UNPAID';
      warn('PAYMENT_STATUS_DERIVED', 'The order has no payment status; it was derived from the payment records');
    } else {
      paymentStatus = 'UNPAID';
      warn('PAYMENT_STATUS_MISSING', 'The order has no payment status and no payment records; it is recorded as UNPAID');
    }
  }
  if (options.recordPayments && payments.length > 0) {
    const sum = payments.filter((p) => p.status === 'PAID' || p.status === 'PARTIALLY_PAID').reduce((s, p) => s + Math.round(p.amount * 100), 0);
    if (sum > totalC && totalC > 0) warn('PAYMENTS_EXCEED_TOTAL', 'The payment records add up to more than the order total');
  }

  // ---- shipping --------------------------------------------------------------------------------
  let shipping: HistoricalShipping | null = null;
  const sh = slice.shipments[0];
  if (sh) {
    const g = (logical: string, n: number) => clip(getField(sh, options, 'shipments', logical) as unknown, n);
    const s: HistoricalShipping = {
      courierName: g('courier', 60), consignmentId: g('consignmentId', 120), trackingNumber: g('trackingNumber', 120),
      trackingUrl: g('trackingUrl', 500), courierStatus: g('status', 60),
    };
    if (s.trackingUrl && !/^https?:\/\//i.test(s.trackingUrl)) { s.trackingUrl = null; warn('TRACKING_URL_DROPPED', 'A tracking link was not an http(s) address and was not stored'); }
    if (Object.values(s).some((v) => v !== null)) shipping = s;
    if (slice.shipments.length > 1) warn('MULTIPLE_SHIPMENTS', 'The order has several shipments; only the first is stored on the order');
  }

  if (errors.length > 0 || !createdAt || !status || !paymentStatus) {
    return { ok: false, errors: [...new Set(errors)].slice(0, 20), legacyOrderId };
  }
  if (historicalExternalId(options.sourceKey, legacyOrderId).length > 120) {
    return { ok: false, errors: ['Legacy order id is too long to store together with the source key (max 120 characters in total)'], legacyOrderId };
  }
  const methodSnapshot = clip(f('paymentMethod') as unknown, 40) ?? payments.find((p) => p.method)?.method ?? null;
  return {
    ok: true,
    order: {
      legacyOrderId, legacyOrderNumber, orderNumber: num.orderNumber, externalOrderNumber: legacyOrderNumber,
      importSource: importSourceFor(options), sourceName: options.sourceLabel.slice(0, 60),
      createdAt: createdAt.toISOString(), updatedAt: (updatedAt ?? createdAt).toISOString(),
      status, paymentStatus, legacyStatus: legacyStatusRaw!, legacyPaymentStatus,
      customer: { legacyId: legacyCustomerId, name, phone, email },
      shippingAddress, shippingAddressSnapshot: Object.keys(snap).length ? { ...snap, source: 'legacy-import' } : null,
      subtotal: cents(subtotalC), discountAmount: cents(discountC), deliveryCharge: cents(shippingC), platformFee: cents(feeC), total: cents(totalC),
      couponCode: clip(f('couponCode') as unknown, 64), paymentMethod: methodSnapshot, deliveryZoneName: clip(f('deliveryZone') as unknown, 120),
      lines, payments, shipping,
      paymentLedger: !options.recordPayments ? 'DISABLED' : payments.length > 0 ? 'WILL_RECORD' : 'NO_PAYMENT_DATA',
      policy: { linkCustomers: options.linkCustomers, recordPayments: options.recordPayments, unmatchedProducts: options.unmatchedProducts, sourceKey: options.sourceKey },
      warnings,
    },
  };
}
