import { percentFee, roundAmount } from '../../common/utils/price-calc.util';

// MINI PHASE 11 - COD fee (replaces the storefront Platform Fee).
//
// (MINI PHASE 00B: the fee amount is now a whole number - Math.round - and the percentage may have decimals.)
// BASIS: 1% of the order's PRODUCT PRICE = the merchandise subtotal, i.e. the sum of
// (effective unit price x quantity) of the order lines, where the effective unit price is the
// one resolveEffectivePrice() already picked (variation price / sale price / campaign / flash
// sale). It is taken BEFORE any coupon discount and EXCLUDES delivery charge and every fee,
// exactly like the value the delivery rules already compare against ("subtotal BEFORE any
// coupon discount"). The fee is therefore never itself discounted and never feeds back into
// the basis.
//
// The fee is stored in the existing per-order fee slot (Order.platformFee, which every total /
// refund / invoice formula already carries exactly once) and tagged Order.feeKind = 'COD'.
// Orders created before this phase keep feeKind 'PLATFORM' and their stored amounts untouched.

export const COD_FEE_PERCENT = 1;
export const FEE_KIND_COD = 'COD';
export const FEE_KIND_PLATFORM = 'PLATFORM';

/** Payment gateways that carry a COD fee. The storefront only ever places cash-on-delivery orders. */
export const COD_FEE_GATEWAYS = ['cod'] as const;
export const EDITABLE_PAYMENT_METHODS = ['cod', 'bkash', 'nagad', 'bank'] as const;

/**
 * MINI PHASE 00B: the fee PERCENTAGE may carry decimals (1.5 stays 1.5, never rounded); the fee AMOUNT is an integer:
 * Math.round(productPrice x percent / 100). Defaults to COD_FEE_PERCENT.
 */
export function computeCodFee(productPrice: number, percent: number = COD_FEE_PERCENT): number {
  return percentFee(productPrice, percent);
}

export function codFeeApplies(gateway: string | null | undefined): boolean {
  return (COD_FEE_GATEWAYS as readonly string[]).includes(String(gateway ?? '').trim().toLowerCase());
}

/** Recompute the fee portion of an order total when Super Admin changes its payment method. */
export function paymentMethodFeeSnapshot(input: { paymentMethod: string; previousMethod?: string; subtotal: number; discountAmount: number; deliveryCharge: number; currentFee?: number; savedCodFee?: number | null; manualCodFee?: boolean }) {
  const isCod = codFeeApplies(input.paymentMethod);
  const priorCodFee = input.savedCodFee ?? (codFeeApplies(input.previousMethod) && input.currentFee !== undefined ? input.currentFee : computeCodFee(input.subtotal));
  const codFeeSnapshot = isCod ? priorCodFee : (input.savedCodFee ?? (codFeeApplies(input.previousMethod) && input.currentFee !== undefined ? input.currentFee : computeCodFee(input.subtotal)));
  const platformFee = isCod ? codFeeSnapshot : 0;
  return {
    platformFee,
    feeKind: isCod ? FEE_KIND_COD : FEE_KIND_PLATFORM,
    codFeeSnapshot,
    codFeeManual: input.manualCodFee ?? false,
    total: roundAmount(input.subtotal - input.discountAmount + input.deliveryCharge + platformFee),
  };
}

/** Label for the order's fee line. Anything not tagged COD is the historical Platform Fee. */
export function orderFeeLabel(feeKind: string | null | undefined): string {
  return feeKind === FEE_KIND_COD ? 'COD Fee' : 'Platform Fee';
}

/**
 * Fee after an admin item edit of a PENDING order.
 * - an explicit admin override always wins;
 * - a storefront COD-fee order (feeKind 'COD') follows its new product price: 1% of the new subtotal, exactly like checkout;
 * - every other order (all historical PLATFORM-kind orders, admin-created orders) keeps the stored fee snapshot untouched.
 */
export function feeAfterItemEdit(input: {
  feeKind: string | null | undefined;
  currentFee: number;
  newSubtotal: number;
  override?: number;
}): number {
  if (input.override !== undefined) return roundAmount(input.override);
  if (input.feeKind === FEE_KIND_COD) return computeCodFee(input.newSubtotal);
  return roundAmount(input.currentFee);
}
