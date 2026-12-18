// MINI PHASE 10 - Product List inline Price & Stock editing. PURE helpers (no Nest / Prisma imports) so they run under plain
// `node --test`. The authoritative rules live here and in product-inline-edit.tx.ts; the browser only mirrors them.

import { calcAutoFinalPrice, storedFinalPriceIsOverride } from '../../common/utils/price-calc.util';
import { checkWholePrice } from '../../common/utils/integer-price.util';

/** Inventory.quantity is a 32-bit Int column. */
export const MAX_WHOLE_QUANTITY = 2_147_483_647;

export type WholeQuantityResult = { ok: true; value: number } | { ok: false; reason: string };

/**
 * Strict stock check. Accepts a JS integer >= 0 or a string of digits only ("12", " 12 ").
 * Rejects (never rounds / coerces): 1.5, "1.5", "1.0", -1, "-1", "", " ", null, true, [], {}, NaN, Infinity, "1e3", "0x10".
 */
export function checkWholeQuantity(raw: unknown): WholeQuantityResult {
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const t = raw.trim();
    if (t === '') return { ok: false, reason: 'is required' };
    if (/^[+-]?\d*\.\d+$/.test(t)) return { ok: false, reason: 'must be a whole number (no decimals)' };
    if (/^-\d+$/.test(t)) return { ok: false, reason: 'cannot be negative' };
    if (!/^\d+$/.test(t)) return { ok: false, reason: 'must be a whole number' };
    n = Number(t);
  } else {
    return { ok: false, reason: 'must be a whole number' };
  }
  if (Number.isNaN(n)) return { ok: false, reason: 'must be a whole number' };
  if (!Number.isFinite(n)) return { ok: false, reason: 'must be a finite whole number' };
  if (!Number.isInteger(n)) return { ok: false, reason: 'must be a whole number (no decimals)' };
  if (n < 0) return { ok: false, reason: 'cannot be negative' };
  if (n > MAX_WHOLE_QUANTITY) return { ok: false, reason: `cannot exceed ${MAX_WHOLE_QUANTITY}` };
  return { ok: true, value: n };
}

/** The "value the admin last saw" used for stale-update detection: any finite, non-negative number (legacy decimal prices exist). */
export function checkExpectedNumber(raw: unknown): { ok: true; value: number } | { ok: false } {
  let n: number;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw.trim())) n = Number(raw.trim());
  else return { ok: false };
  return Number.isFinite(n) && n >= 0 ? { ok: true, value: n } : { ok: false };
}

/** Client-generated idempotency key of ONE save click (reused verbatim on a retry of that same save). */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** stockLedger.dedupeKey is VARCHAR(80) UNIQUE: "ple:" + up to 64 chars. */
export const stockDedupeKey = (requestId: string) => `ple:${requestId}`;

export interface PricedRow {
  price: unknown;
  salePrice: unknown;
  discountType: string | null | undefined;
  discountValue: unknown;
}

export type SalePriceResult = { ok: true; salePrice: number | null } | { ok: false; reason: string };


/**
 * The stored salePrice a variation must carry after its price changes to `newPrice`, using the SAME rule the Product Edit form
 * applies (calcSalePrice): FLAT -> price - value (min 0), PERCENTAGE -> price - price*value/100, NONE -> equal to the price.
 * Pricing resolves `salePrice ?? price`, so a stale salePrice would silently keep charging the OLD price - it must follow.
 * MP07: the derived sale price must itself be whole; a fraction is REJECTED, never rounded. A NONE row that carries a custom
 * sale price (different from its old regular price) is refused: the admin must use the full Product Edit page.
 */
export function deriveSalePrice(row: PricedRow, newPrice: number): SalePriceResult {
  const type = row.discountType ?? 'NONE';
  const dv = Number(row.discountValue) || 0;
  if (type !== 'NONE' && type !== 'FLAT' && type !== 'PERCENTAGE') {
    return { ok: false, reason: 'This variation has an unsupported discount type. Edit it on the Product Edit page.' };
  }
  // MINI PHASE 00B: a MANUAL final price (stored salePrice that differs from price + discount) is never silently replaced by a
  // quick price edit - the admin must review it on the Product Edit page.
  if (storedFinalPriceIsOverride(row)) {
    return { ok: false, reason: 'This variation has a manually set final price. Edit it on the Product Edit page.' };
  }
  const whole = checkWholePrice(newPrice);
  if (!whole.ok) return { ok: false, reason: `Price ${whole.reason}` };
  if (type === 'NONE' && (row.salePrice === null || row.salePrice === undefined)) return { ok: true, salePrice: null };
  // percentage kept exactly (2.88 stays 2.88); the calculated amount is rounded once -> whole final price, never rejected
  return { ok: true, salePrice: calcAutoFinalPrice({ price: newPrice, discountType: type, discountValue: dv }).autoFinalPrice };
}
