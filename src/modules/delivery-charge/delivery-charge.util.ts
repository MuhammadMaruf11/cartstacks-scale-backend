import { percentAmount, roundAmount } from '../../common/utils/price-calc.util';
import { Decimal } from '@prisma/client/runtime/library';

export interface DeliveryZoneInput {
  charge: number | string | Decimal;
  baseWeight: number;
  additionalWeightUnit: number;
  additionalCharge: number | string | Decimal;
  // Optional weight-band tariff (see schema.prisma, DeliveryCharge). Absent /
  // false = legacy base + additional model.
  useWeightBands?: boolean;
  bandFirstCharge?: number | string | Decimal | null;
  bandSecondCharge?: number | string | Decimal | null;
  bandExtraCharge?: number | string | Decimal | null;
}

// Band boundaries in GRAMS. Weights are converted to whole grams first so a
// float such as 0.5000000001 kg or 1.0000001 kg never lands in the wrong band.
export const BAND_FIRST_GRAMS = 500; // up to 500 g           -> first rate
export const BAND_SECOND_GRAMS = 1000; // above 500 g, <= 1 kg -> + second rate
export const BAND_EXTRA_UNIT_GRAMS = 1000; // above 1 kg: + extra rate per started 1,000 g

const toRate = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/** The three band rates when the zone uses a COMPLETE, valid band tariff; else null. */
export function weightBandRates(
  zone: DeliveryZoneInput,
): { first: number; second: number; extra: number } | null {
  if (!zone.useWeightBands) return null;
  const first = toRate(zone.bandFirstCharge);
  const second = toRate(zone.bandSecondCharge);
  const extra = toRate(zone.bandExtraCharge);
  // An incomplete / invalid band set is never guessed: the zone falls back to
  // its stored legacy charge (admin writes are validated so this only guards
  // hand-edited data).
  if (first === null || second === null || extra === null) return null;
  return { first, second, extra };
}

/**
 * Weight-band charge. Boundaries are inclusive on the upper side:
 *   <= 500 g          : first
 *   501 g .. 1,000 g  : first + second
 *   1,001 g .. 2,000 g: first + second + 1 x extra
 *   2,001 g .. 3,000 g: first + second + 2 x extra  ... and so on.
 * 0 g / missing / invalid weight is billed as the first band.
 */
export function calculateWeightBandCharge(
  rates: { first: number; second: number; extra: number },
  weightKg: number,
): number {
  const grams = Number.isFinite(weightKg) && weightKg > 0 ? Math.round(weightKg * 1000) : 0;
  let charge = rates.first;
  if (grams > BAND_FIRST_GRAMS) charge += rates.second;
  if (grams > BAND_SECOND_GRAMS) {
    charge += Math.ceil((grams - BAND_SECOND_GRAMS) / BAND_EXTRA_UNIT_GRAMS) * rates.extra;
  }
  return charge;
}

// Base-weight + additional-weight delivery charge calculation, e.g.
// "first 1 KG = 60, every additional 1 KG = 15". Weight at or under
// baseWeight is billed at the flat base charge; anything above is billed
// in additionalWeightUnit increments, rounded up (so 1.2kg over a 1kg
// unit still bills a full extra unit).

export function calculateDeliveryCharge(
  zone: DeliveryZoneInput,
  weightKg: number,
): number {
  const bands = weightBandRates(zone);
  if (bands) return calculateWeightBandCharge(bands, weightKg);

  const baseCharge = Number(zone.charge);
  const extraCharge = Number(zone.additionalCharge);
  const baseWeight = zone.baseWeight > 0 ? zone.baseWeight : 1;
  const unit = zone.additionalWeightUnit > 0 ? zone.additionalWeightUnit : 1;

  // A NaN / Infinity / negative weight is treated as 0 kg (base charge only)
  // instead of leaking NaN into an order total.
  const weight = Number.isFinite(weightKg) ? Math.max(0, weightKg) : 0;
  if (weight <= baseWeight || extraCharge <= 0) {
    return baseCharge;
  }

  const extraWeight = weight - baseWeight;
  const extraUnits = Math.ceil(extraWeight / unit);
  return baseCharge + extraUnits * extraCharge;
}

// ---------------------------------------------------------------------------
// Optional rule layer (DeliveryChargeRule) — applied on top of the
// zone/weight charge above. With no active rules this is a no-op, so
// existing checkout/order behavior is unchanged until an admin actually
// configures one. Called from exactly two places — order creation
// (orders.service.ts) and the checkout preview
// (DeliveryChargeService.calculateForZone) — so the two can never drift
// apart; there is nowhere else this calculation happens.
//
// The specific business rules (which conditions, which actions, whether
// multiple rules should stack) haven't been supplied by the client — this
// implements a small, concrete subset directly matching the examples given
// (order amount, zone/location, quantity) so the architecture is real and
// working today, while staying easy to extend: adding a new
// conditionType/actionType is one new `case` in the two switches below, not
// a rewrite of the calling code.
export interface DeliveryRuleContext {
  zoneId?: string;
  orderAmount: number; // subtotal before delivery charge
  totalQuantity: number;
}

export interface DeliveryChargeRuleInput {
  conditionType: string;
  conditionParams: any;
  actionType: string;
  actionParams: any;
}

function ruleMatches(rule: DeliveryChargeRuleInput, ctx: DeliveryRuleContext): boolean {
  switch (rule.conditionType) {
    case 'MIN_ORDER_AMOUNT':
      return ctx.orderAmount >= Number(rule.conditionParams?.amount ?? Infinity);
    case 'ZONE':
      return !!ctx.zoneId && ctx.zoneId === rule.conditionParams?.zoneId;
    case 'MIN_QUANTITY':
      return ctx.totalQuantity >= Number(rule.conditionParams?.quantity ?? Infinity);
    default:
      // Unknown condition type (e.g. saved by a newer version, or a typo)
      // never matches — fails safe rather than accidentally discounting
      // every order.
      return false;
  }
}

function applyAction(baseCharge: number, rule: DeliveryChargeRuleInput): number {
  switch (rule.actionType) {
    case 'FREE_DELIVERY':
      return 0;
    case 'FLAT_DISCOUNT':
      return Math.max(0, baseCharge - Number(rule.actionParams?.amount ?? 0));
    case 'PERCENTAGE_DISCOUNT': {
      const percent = Math.min(100, Math.max(0, Number(rule.actionParams?.percent ?? 0)));
      return Math.max(0, roundAmount(baseCharge) - percentAmount(baseCharge, percent)); // 00B: percent kept, amount whole
    }
    case 'FLAT_OVERRIDE':
      return Math.max(0, Number(rule.actionParams?.amount ?? baseCharge));
    default:
      // Unknown action type — leave the charge untouched rather than
      // guessing what it might have meant.
      return baseCharge;
  }
}

// Rules don't stack — the first (by priority, ascending) active rule that
// matches wins, and its action is the final answer. This is a deliberately
// simple, predictable model until the client specifies whether/how
// multiple simultaneous discounts should combine.
export function applyDeliveryChargeRules(
  baseCharge: number,
  ctx: DeliveryRuleContext,
  rules: DeliveryChargeRuleInput[],
): number {
  const sorted = [...rules].sort((a: any, b: any) => (a.priority ?? 0) - (b.priority ?? 0));
  for (const rule of sorted) {
    if (ruleMatches(rule, ctx)) {
      return applyAction(baseCharge, rule);
    }
  }
  return baseCharge;
}
// ---------------------------------------------------------------------------
// Single authoritative delivery quote.
//
// Order creation (OrdersService.create) and the checkout preview
// (OrdersService.quote -> create(dryRun)) both go through THIS function, so
// the zone/weight charge, the admin rule layer and the delivery-coupon layer
// are evaluated identically for identical input. Nothing client-supplied is
// an input: weight, subtotal and quantity are derived server-side from the
// resolved order lines.

/** Total weight in kg of resolved order lines. Missing / invalid / negative
 *  variation weights count as 0 kg (same rule as the storefront cart). */
export function totalWeightKg(
  lines: { weight?: unknown; quantity: number }[],
): number {
  return lines.reduce((sum, line) => {
    const w = Number(line.weight ?? 0);
    const unitWeight = Number.isFinite(w) && w > 0 ? w : 0;
    return sum + unitWeight * line.quantity;
  }, 0);
}

export interface DeliveryCouponInput {
  /** % off the delivery charge for a Dhaka zone (Coupon.discountValue). */
  discountValue: number | string | { toString(): string };
  /** % off for any other zone (Coupon.outsideZoneDiscountValue). */
  outsideZoneDiscountValue?: number | string | { toString(): string } | null;
}

export interface DeliveryQuoteInput {
  zone: DeliveryZoneInput & { id: string; isDhaka?: boolean };
  /** Weight of the whole order in kg. */
  weightKg: number;
  /** Order subtotal BEFORE any coupon discount (rules compare against this). */
  orderAmount: number;
  totalQuantity: number;
  rules: (DeliveryChargeRuleInput & { priority?: number })[];
  /** Customer-specific delivery coupon, applied last. */
  deliveryCoupon?: DeliveryCouponInput | null;
}

/** Unrounded delivery charge; callers round once with roundMoney(). */
export function quoteDeliveryCharge(input: DeliveryQuoteInput): number {
  let charge = calculateDeliveryCharge(input.zone, input.weightKg);

  if (input.rules.length > 0) {
    charge = applyDeliveryChargeRules(
      charge,
      {
        zoneId: input.zone.id,
        orderAmount: input.orderAmount,
        totalQuantity: input.totalQuantity,
      },
      input.rules,
    );
  }

  if (input.deliveryCoupon) {
    const pct = input.zone.isDhaka
      ? Number(input.deliveryCoupon.discountValue)
      : Number(input.deliveryCoupon.outsideZoneDiscountValue ?? 0);
    const safePct = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0;
    charge = Math.max(0, roundAmount(charge) - percentAmount(charge, safePct)); // 00B: percent kept, amount whole
  }

  return charge;
}
