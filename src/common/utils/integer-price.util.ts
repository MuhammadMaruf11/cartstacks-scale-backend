// MINI PHASE 07 - Integer-only Product & Variation prices. PURE (no Nest / Prisma imports) so it runs under plain `node --test`.
//
// A price field accepts a WHOLE, NON-NEGATIVE number only. Anything else is REJECTED, never rounded or truncated:
//   accepted: 0, 25, 4500, "4500", " 4500 "
//   rejected: 12.5, "12.50", "12.0", -1, "-5", NaN, Infinity, "abc", "1e3", "0x10", true, {}, []
// The column stays Decimal(12,2) (it holds integers losslessly), so no migration is needed and legacy decimal rows stay readable.
// Orders / payments / refunds / accounting amounts never go through this file.

/** Decimal(12,2) = 10 integer digits. */
export const MAX_WHOLE_PRICE = 9_999_999_999;

/** The price fields of a Product variation this phase covers. (discountValue is a rate/amount of a discount, not a price.) */
export const VARIATION_PRICE_FIELDS = ['price', 'salePrice', 'purchasePrice'] as const;

export type WholePriceResult = { ok: true; value: number } | { ok: false; reason: string };

/** Strict check of ONE value. Never coerces a decimal into a whole number. */
export function checkWholePrice(raw: unknown): WholePriceResult {
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const t = raw.trim();
    if (t === '') return { ok: false, reason: 'is required' };
    // MINI PHASE 00D: a leading "+" is malformed input (the frontend rejects it too); "-5" still matches so it reads "cannot be negative".
    if (!/^-?\d+$/.test(t)) {
      return { ok: false, reason: /^-?\d*\.\d+$/.test(t) ? 'must be a whole number (no decimals)' : 'must be a whole number' };
    }
    n = Number(t);
  } else {
    return { ok: false, reason: 'must be a whole number' };
  }
  if (Number.isNaN(n)) return { ok: false, reason: 'must be a whole number' };
  if (!Number.isFinite(n)) return { ok: false, reason: 'must be a finite whole number' };
  if (!Number.isInteger(n)) return { ok: false, reason: 'must be a whole number (no decimals)' };
  if (n < 0) return { ok: false, reason: 'cannot be negative' };
  if (n > MAX_WHOLE_PRICE) return { ok: false, reason: `cannot exceed ${MAX_WHOLE_PRICE}` };
  return { ok: true, value: n };
}

export const isWholePrice = (raw: unknown): boolean => checkWholePrice(raw).ok;

const blank = (v: unknown) => v === undefined || v === null || v === '';

/**
 * Validates the price fields of a list of variations (as submitted: objects with price / salePrice / purchasePrice).
 * Absent / null / '' optional values are skipped (they mean "not set"); `price` is checked when present.
 * Returns one message per bad field, e.g. `Variation 2: "salePrice" must be a whole number (no decimals)`.
 */
export function wholePriceErrors(variations: unknown, opts: { requirePrice?: boolean } = {}): string[] {
  if (!Array.isArray(variations)) return [];
  const errors: string[] = [];
  variations.forEach((v, i) => {
    if (!v || typeof v !== 'object') return;
    for (const f of VARIATION_PRICE_FIELDS) {
      const raw = (v as Record<string, unknown>)[f];
      if (blank(raw)) {
        if (f === 'price' && opts.requirePrice) errors.push(`Variation ${i + 1}: "price" is required`);
        continue;
      }
      const r = checkWholePrice(raw);
      if (!r.ok) errors.push(`Variation ${i + 1}: "${f}" ${r.reason}`);
    }
  });
  return errors;
}

/** CSV import cell -> whole price, or undefined when it is not one ("12.5", "12.00", "-1", "1e3", "abc", "" ...). Never rounds. */
export function parseWholePrice(raw: string): number | undefined {
  const r = checkWholePrice(typeof raw === 'string' ? raw : NaN);
  return r.ok && /^\d+$/.test(raw.trim()) ? r.value : undefined;
}

/**
 * CSV export cell for a stored price. A whole price has no ".00" (so an export re-imports unchanged). A LEGACY decimal that
 * still exists in the database is shown as stored (2 decimals): never rounded, never hidden.
 */
export function priceCsvText(d: unknown): string {
  if (d === null || d === undefined) return '';
  const n = Number(d);
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}
