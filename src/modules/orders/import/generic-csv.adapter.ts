import type {
  AdapterMapResult,
  NormalizedImportLine,
  OrderImportAdapter,
} from './order-import.adapter';

// BIKUBUY GENERIC IMPORT TEMPLATE ("generic-v1").
//
// This is Bikubuy's OWN neutral template, not any marketplace's export format. It exists so the import
// infrastructure can be used and tested before real marketplace samples arrive. A person (or a script)
// prepares a file in this layout. It deliberately maps nothing source-specific.
//
// Columns (case-insensitive headers):
//   external_order_id   required  the order's id in the source system (the dedupe key, with the source name)
//   customer_name       required
//   customer_phone      required
//   shipping_address    required
//   items               required  "SKU*qty*unitPrice" entries separated by "|"   e.g.  TS-RED-M*2*450|CAP-01*1*300
//   subtotal            required  sum of the items' qty*unitPrice
//   total               required  must equal subtotal - discount_amount + delivery_charge
//   customer_email      optional
//   discount_amount     optional  default 0
//   delivery_charge     optional  default 0
//   external_status     optional  free text kept for audit; NOT mapped to a Bikubuy status
//   external_payment_status optional free text kept for audit; NOT a Bikubuy payment record
//   ordered_at          optional  strict ISO 8601 date/time (no offset = UTC), informational; kept in the retained row only
export const GENERIC_REQUIRED = [
  'external_order_id',
  'customer_name',
  'customer_phone',
  'shipping_address',
  'items',
  'subtotal',
  'total',
] as const;
export const GENERIC_OPTIONAL = [
  'customer_email',
  'discount_amount',
  'delivery_charge',
  'external_status',
  'external_payment_status',
  'ordered_at',
] as const;

// 11DE: separators are a literal space or hyphen only (the old `\s` also let a tab / line break through into the stored
// phone), and the value must END in a digit. At least 7 digits are checked separately (see mapRow), so "0--------" no
// longer passes.
const PHONE_RE = /^\+?[0-9][0-9 -]{5,18}[0-9]$/;
const PHONE_MIN_DIGITS = 7;
// 11DE: the external order id is the dedupe key and is shown in the UI; a line break / control character in it is a
// malformed value, never a real id.
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
// 11DE: strict ISO 8601 for ordered_at (the documented format). `new Date(text)` accepted "1", "Nov 5", "03/04/2026"
// and silently rolled "2026-02-30" into March.
const ORDERED_AT_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MONEY_RE = /^\d{1,10}(\.\d{1,2})?$/;
const MAX_LINES = 50;
const cents = (n: number) => Math.round(n * 100);

/**
 * 11DE: strict ISO 8601 -> ISO string (UTC), or null when the text is not a real calendar date/time.
 * Accepted: YYYY-MM-DD, YYYY-MM-DDTHH:mm[:ss[.fff]] with an optional Z / +HH:MM / +HHMM offset (a space may replace T).
 * A value without an offset is read as UTC, so the result never depends on the server's time zone.
 */
export function parseOrderedAt(text: string): string | null {
  const m = ORDERED_AT_RE.exec(text);
  if (!m) return null;
  const [y, mo, d, hh = '00', mi = '00', ss = '00', frac = '', tz = 'Z'] = m.slice(1);
  const Y = Number(y);
  const M = Number(mo);
  const D = Number(d);
  const H = Number(hh);
  const I = Number(mi);
  const S = Number(ss);
  if (M < 1 || M > 12 || D < 1 || H > 23 || I > 59 || S > 59) return null;
  if (D > new Date(Date.UTC(Y, M, 0)).getUTCDate()) return null; // e.g. 30 February
  let offsetMin = 0;
  if (tz.toUpperCase() !== 'Z') {
    const digits = tz.slice(1).replace(':', '');
    const oh = Number(digits.slice(0, 2));
    const om = Number(digits.slice(2, 4));
    if (oh > 14 || om > 59) return null;
    offsetMin = (tz[0] === '-' ? -1 : 1) * (oh * 60 + om);
  }
  const ms = Number(frac.padEnd(3, '0').slice(0, 3));
  const t = Date.UTC(Y, M - 1, D, H, I, S, ms) - offsetMin * 60000;
  const out = new Date(t);
  return Number.isNaN(out.getTime()) ? null : out.toISOString();
}

function money(raw: string | undefined, field: string, errors: string[], dflt?: number): number {
  const v = (raw ?? '').trim();
  if (v === '') {
    if (dflt !== undefined) return dflt;
    errors.push(`${field} is required`);
    return 0;
  }
  if (!MONEY_RE.test(v)) {
    errors.push(`${field} must be a non-negative amount with at most 2 decimals`);
    return 0;
  }
  return Number(v);
}

export const genericCsvAdapter: OrderImportAdapter = {
  key: 'generic-v1',
  label: 'CartStacks Scale generic CSV template',
  description:
    'CartStacks Scale neutral template (one row per order). Not a marketplace format. External status/payment text is stored for audit only.',
  requiredColumns: GENERIC_REQUIRED,
  optionalColumns: GENERIC_OPTIONAL,
  requiresSourceName: true,

  mapRow(raw): AdapterMapResult {
    const errors: string[] = [];
    const get = (k: string) => (raw[k] ?? '').trim();

    const externalOrderId = get('external_order_id');
    if (!externalOrderId) errors.push('external_order_id is required');
    else if (externalOrderId.length > 120) errors.push('external_order_id is longer than 120 characters');
    else if (CONTROL_CHARS_RE.test(externalOrderId)) errors.push('external_order_id must not contain line breaks or control characters');

    const customerName = get('customer_name');
    if (!customerName) errors.push('customer_name is required');
    else if (customerName.length > 120) errors.push('customer_name is longer than 120 characters');

    const customerPhone = get('customer_phone');
    if (!PHONE_RE.test(customerPhone) || customerPhone.replace(/\D/g, '').length < PHONE_MIN_DIGITS) {
      errors.push('customer_phone is not a valid phone number');
    }

    const customerEmail = get('customer_email');
    if (customerEmail && (!EMAIL_RE.test(customerEmail) || customerEmail.length > 200)) {
      errors.push('customer_email is not a valid email address');
    }

    const shippingAddress = get('shipping_address');
    if (shippingAddress.length < 5) errors.push('shipping_address is too short');
    else if (shippingAddress.length > 500) errors.push('shipping_address is longer than 500 characters');

    const lines: NormalizedImportLine[] = [];
    const itemsText = get('items');
    if (!itemsText) {
      errors.push('items is required');
    } else {
      const parts = itemsText.split('|').map((p) => p.trim()).filter(Boolean);
      if (parts.length === 0 || parts.length > MAX_LINES) {
        errors.push(`items must contain between 1 and ${MAX_LINES} entries`);
      }
      const seen = new Set<string>();
      for (const part of parts.slice(0, MAX_LINES)) {
        const seg = part.split('*').map((s) => s.trim());
        if (seg.length !== 3) {
          errors.push(`item "${part.slice(0, 40)}" must look like SKU*quantity*unitPrice`);
          continue;
        }
        const [sku, q, p] = seg;
        const qty = Number(q);
        if (!sku || sku.length > 100) errors.push('item SKU is missing or too long');
        else if (seen.has(sku.toLowerCase())) errors.push(`SKU "${sku}" appears more than once in items`);
        else seen.add(sku.toLowerCase());
        if (!/^\d{1,6}$/.test(q) || qty < 1 || qty > 100000) {
          errors.push(`quantity for "${sku}" must be a whole number of at least 1`);
          continue;
        }
        if (!MONEY_RE.test(p)) {
          errors.push(`unit price for "${sku}" must be a non-negative amount with at most 2 decimals`);
          continue;
        }
        lines.push({ sku, quantity: qty, unitPrice: Number(p) });
      }
    }

    const subtotal = money(raw['subtotal'], 'subtotal', errors);
    const discountAmount = money(raw['discount_amount'], 'discount_amount', errors, 0);
    const deliveryCharge = money(raw['delivery_charge'], 'delivery_charge', errors, 0);
    const total = money(raw['total'], 'total', errors);

    if (errors.length === 0) {
      const lineSum = lines.reduce((s, l) => s + cents(l.unitPrice) * l.quantity, 0);
      if (lineSum !== cents(subtotal)) errors.push('subtotal does not equal the sum of the item lines');
      if (cents(discountAmount) > cents(subtotal)) errors.push('discount_amount is greater than subtotal');
      if (cents(total) !== cents(subtotal) - cents(discountAmount) + cents(deliveryCharge)) {
        errors.push('total must equal subtotal - discount_amount + delivery_charge');
      }
    }

    let orderedAt: string | null = null;
    const orderedRaw = get('ordered_at');
    if (orderedRaw) {
      orderedAt = parseOrderedAt(orderedRaw);
      if (orderedAt === null) errors.push('ordered_at must be an ISO 8601 date/time such as 2026-11-10T14:30:00+06:00');
    }

    const externalStatus = get('external_status').slice(0, 60) || null;
    const externalPaymentStatus = get('external_payment_status').slice(0, 60) || null;

    if (errors.length) return { ok: false, errors };
    return {
      ok: true,
      order: {
        externalOrderId,
        customerName,
        customerPhone,
        customerEmail: customerEmail || null,
        shippingAddress,
        lines,
        subtotal,
        discountAmount,
        deliveryCharge,
        total,
        externalStatus,
        externalPaymentStatus,
        orderedAt,
      },
    };
  },
};
