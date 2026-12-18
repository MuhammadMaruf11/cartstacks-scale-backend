// MINI PHASE 00B - ONE place that defines how percentages and monetary amounts are calculated. PURE (no Nest / Prisma
// imports) so it runs under plain `node --test` and can be mirrored 1:1 by the frontend (src/lib/priceCalc.ts).
//
// TWO DIFFERENT RULES:
//   A. A PERCENTAGE keeps its decimals. 2.88% stays exactly 2.88 - it is validated, never rounded.
//   B. A CALCULATED MONEY AMOUNT is an integer. After a percentage / fee is applied the result goes through
//      roundAmount() (Math.round) exactly once. Never round the percentage, never round twice.
//
//   1000 at 2.88%  ->  discount Math.round(1000 * 2.88 / 100) = 29  ->  final 971
//
// The percentage columns are Decimal(12,2): a percentage with more than 2 decimals would be silently rounded by the
// database, so checkPercent() REJECTS it instead (the rule "never round a percentage" holds all the way to storage).

import { checkWholePrice, MAX_WHOLE_PRICE } from './integer-price.util';

/** Decimal(12,2) keeps 2 decimals; more would be rounded by the database, so they are rejected. */
export const PERCENT_MAX_DECIMALS = 2;

export type PercentResult = { ok: true; value: number } | { ok: false; reason: string };

/**
 * Strict check of ONE percentage: finite, within [0, 100], at most 2 decimals. Returns the number UNCHANGED
 * ("2.88" -> 2.88). Never rounds.
 */
export function checkPercent(raw: unknown): PercentResult {
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const t = raw.trim();
    if (t === '') return { ok: false, reason: 'is required' };
    if (!/^\d+(\.\d+)?$/.test(t)) return { ok: false, reason: 'must be a valid percentage' };
    const decimals = (t.split('.')[1] ?? '').replace(/0+$/, '').length;
    if (decimals > PERCENT_MAX_DECIMALS) return { ok: false, reason: `can have at most ${PERCENT_MAX_DECIMALS} decimal places` };
    n = Number(t);
  } else {
    return { ok: false, reason: 'must be a valid percentage' };
  }
  if (!Number.isFinite(n)) return { ok: false, reason: 'must be a valid percentage' };
  if (n < 0) return { ok: false, reason: 'cannot be negative' };
  if (n > 100) return { ok: false, reason: 'cannot exceed 100' };
  // number input: 2.888 has 3 decimals. Compare against the 2-decimal form without rounding the stored value.
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-7) return { ok: false, reason: `can have at most ${PERCENT_MAX_DECIMALS} decimal places` };
  return { ok: true, value: n };
}

/**
 * THE rounding rule for a calculated currency amount: Math.round, after dropping binary-float noise
 * (28.799999999999997 / 1.4999999999999998 style results). Non-finite -> 0. Never used on a percentage.
 */
export function roundAmount(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clean = Number(value.toPrecision(15));
  return Math.round(clean);
}

/** `percent`% of `base` as an integer amount: Math.round(base * percent / 100). */
export function percentAmount(base: number, percent: number): number {
  if (!Number.isFinite(base) || !Number.isFinite(percent)) return 0;
  return roundAmount((base * percent) / 100);
}

export interface PercentDiscount {
  /** the percentage, exactly as given (2.88 stays 2.88) */
  percent: number;
  /** integer discount amount, never above the base */
  discountAmount: number;
  /** base - discountAmount, integer, never negative */
  finalAmount: number;
}

/** Applies a percentage discount to an integer-or-not base; the amount is rounded once, the percentage never. */
export function applyPercentDiscount(base: number, percent: number): PercentDiscount {
  const safeBase = Number.isFinite(base) && base > 0 ? base : 0;
  const discountAmount = Math.min(percentAmount(safeBase, percent), roundAmount(safeBase));
  return { percent, discountAmount, finalAmount: Math.max(0, roundAmount(safeBase) - discountAmount) };
}

/** A FLAT discount amount as an integer, clamped to [0, base]. */
export function flatDiscountAmount(base: number, flat: number): number {
  const safeBase = Number.isFinite(base) && base > 0 ? roundAmount(base) : 0;
  const amount = Number.isFinite(flat) && flat > 0 ? roundAmount(flat) : 0;
  return Math.min(amount, safeBase);
}

/** Coupon / order-level discount on a subtotal: PERCENTAGE | FLAT | anything else -> 0. Integer, never above the subtotal. */
export function discountOnSubtotal(subtotal: number, discountType: string | null | undefined, discountValue: number): number {
  if (discountType === 'PERCENTAGE') return applyPercentDiscount(subtotal, discountValue).discountAmount;
  if (discountType === 'FLAT') return flatDiscountAmount(subtotal, discountValue);
  return 0;
}

/** Fee of `percent`% on a product price (COD fee). Integer, 0 for a non-positive / non-finite price. */
export function percentFee(productPrice: number, percent: number): number {
  if (!Number.isFinite(productPrice) || productPrice <= 0) return 0;
  if (!Number.isFinite(percent) || percent <= 0) return 0;
  return percentAmount(productPrice, percent);
}

// ---------------------------------------------------------------------------------------------------------------------
// Variation pricing: original price, discount, calculated discount amount, automatic final price, manual final price.

export type VariationDiscountType = 'NONE' | 'FLAT' | 'PERCENTAGE';

export interface VariationPricingInput {
  price: number;
  discountType?: string | null;
  /** FLAT: amount. PERCENTAGE: the percentage (decimals kept). */
  discountValue?: number | string | null;
  /**
   * Manual final price. `undefined` / `null` / '' = no override (the final price is the automatic one).
   * Anything else must be a whole, non-negative number - validated, never rounded.
   */
  finalPriceOverride?: unknown;
}

export interface VariationPricing {
  /** 1. original price */
  originalPrice: number;
  discountType: VariationDiscountType;
  /** 2. discount percentage (PERCENTAGE only, decimals preserved), else null */
  discountPercent: number | null;
  /** 3. calculated discount amount (integer) */
  discountAmount: number;
  /** 4. automatically calculated final price (integer) */
  autoFinalPrice: number;
  /** 5. manually overridden final price, or null */
  manualFinalPrice: number | null;
  /** what the customer pays per unit: manual when overridden, else automatic */
  finalPrice: number;
  isOverridden: boolean;
}

export type VariationPricingResult = { ok: true; pricing: VariationPricing } | { ok: false; errors: string[] };

const blank = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/** The original calculation only: no override considered. */
export function calcAutoFinalPrice(input: Pick<VariationPricingInput, 'price' | 'discountType' | 'discountValue'>): {
  discountAmount: number;
  autoFinalPrice: number;
} {
  const price = Number(input.price);
  const value = Number(input.discountValue) || 0;
  if (!Number.isFinite(price) || price <= 0) return { discountAmount: 0, autoFinalPrice: 0 };
  if (input.discountType === 'PERCENTAGE') {
    const d = applyPercentDiscount(price, value);
    return { discountAmount: d.discountAmount, autoFinalPrice: d.finalAmount };
  }
  if (input.discountType === 'FLAT') {
    const discountAmount = flatDiscountAmount(price, value);
    return { discountAmount, autoFinalPrice: roundAmount(price) - discountAmount };
  }
  return { discountAmount: 0, autoFinalPrice: roundAmount(price) };
}

/**
 * Validates and resolves the pricing of ONE variation. The backend calls this with whatever the client sent and trusts
 * NONE of the client's calculated numbers: the automatic final price is always recomputed here.
 */
export function resolveVariationPricing(input: VariationPricingInput): VariationPricingResult {
  const errors: string[] = [];

  const priceCheck = checkWholePrice(input.price);
  if (!priceCheck.ok) errors.push(`"price" ${priceCheck.reason}`);

  const type = (input.discountType ?? 'NONE') as string;
  if (type !== 'NONE' && type !== 'FLAT' && type !== 'PERCENTAGE') errors.push('"discountType" must be NONE, FLAT or PERCENTAGE');

  let discountValue = 0;
  if (type === 'PERCENTAGE') {
    const p = blank(input.discountValue) ? ({ ok: true, value: 0 } as const) : checkPercent(input.discountValue);
    if (!p.ok) errors.push(`"discountValue" ${p.reason}`);
    else discountValue = p.value;
  } else if (type === 'FLAT') {
    const n = blank(input.discountValue) ? 0 : Number(input.discountValue);
    if (!Number.isFinite(n) || n < 0) errors.push('"discountValue" must be a non-negative amount');
    else discountValue = n;
  }

  let manual: number | null = null;
  if (!blank(input.finalPriceOverride)) {
    const f = checkWholePrice(input.finalPriceOverride);
    if (!f.ok) errors.push(`"finalPrice" ${f.reason}`);
    else manual = f.value;
  }

  if (errors.length || !priceCheck.ok) return { ok: false, errors };

  const type2 = type as VariationDiscountType;
  const auto = calcAutoFinalPrice({ price: priceCheck.value, discountType: type2, discountValue });
  const isOverridden = manual !== null && manual !== auto.autoFinalPrice;
  return {
    ok: true,
    pricing: {
      originalPrice: priceCheck.value,
      discountType: type2,
      discountPercent: type2 === 'PERCENTAGE' ? discountValue : null,
      discountAmount: auto.discountAmount,
      autoFinalPrice: auto.autoFinalPrice,
      manualFinalPrice: isOverridden ? manual : null,
      finalPrice: isOverridden && manual !== null ? manual : auto.autoFinalPrice,
      isOverridden,
    },
  };
}

/**
 * Is the STORED sale price a manual override? Existing rows carry no flag: a stored salePrice that differs from what the
 * stored price + discount calculate to was set by hand (this also covers legacy "custom sale price" rows). No migration.
 */
export function storedFinalPriceIsOverride(row: {
  price: unknown;
  salePrice: unknown;
  discountType?: string | null;
  discountValue?: unknown;
}): boolean {
  if (row.salePrice === null || row.salePrice === undefined || row.salePrice === '') return false;
  const sale = Number(row.salePrice);
  if (!Number.isFinite(sale)) return false;
  const auto = calcAutoFinalPrice({ price: Number(row.price), discountType: row.discountType, discountValue: Number(row.discountValue) || 0 });
  return sale !== auto.autoFinalPrice;
}

export { MAX_WHOLE_PRICE };
