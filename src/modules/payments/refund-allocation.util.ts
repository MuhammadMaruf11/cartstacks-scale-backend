import type { PlatformFeeRefundPolicy } from './refund-policy.util';

// Which part of a refund is the customer-paid platform fee?
//
// A refund row stores `platformFeeAmount` so product/delivery money and the fee
// stay separately identifiable (the order snapshot already keeps subtotal,
// discount, delivery and fee separate). All values are integer cents.
//
//   fee = 0            -> the portion is 0 and nothing may be claimed.
//   MANUAL             -> the admin MUST state it (0 = keep the fee). No guess.
//   RETAIN_FEE         -> always 0 (a non-zero request is refused).
//   REFUND_FEE         -> derived: goods + delivery are returned first, the fee
//                         last; a supplied value must equal the derived one.
// In every case: 0 <= portion <= refund and the order's fee portions never sum
// above the order's fee.
export interface FeeAllocationInput {
  policy: PlatformFeeRefundPolicy;
  orderTotalCents: number;
  feeCents: number;
  /** all refunds already recorded on the order (any row) */
  alreadyRefundedCents: number;
  /** sum of platformFeeAmount over already-recorded refund rows */
  alreadyFeeRefundedCents: number;
  refundCents: number;
  /** what the admin sent, in cents; undefined = not provided */
  requestedFeeCents?: number;
}

export function allocateRefundFee(i: FeeAllocationInput): { feeCents: number; error?: string } {
  const money = (c: number) => (c / 100).toFixed(2);
  const fail = (error: string) => ({ feeCents: 0, error });

  if (i.feeCents <= 0) {
    if (i.requestedFeeCents && i.requestedFeeCents > 0) {
      return fail('This order has no platform fee, so no part of the refund can be a platform-fee refund');
    }
    return { feeCents: 0 };
  }
  const remainingFee = Math.max(0, i.feeCents - i.alreadyFeeRefundedCents);
  const requested = i.requestedFeeCents;
  if (requested !== undefined && (!Number.isInteger(requested) || requested < 0)) {
    return fail('The platform-fee portion must be 0 or more');
  }

  if (i.policy === 'RETAIN_FEE') {
    if (requested) return fail('The platform-fee refund policy is RETAIN_FEE: the fee cannot be part of a refund');
    return { feeCents: 0 };
  }

  let portion: number;
  if (i.policy === 'REFUND_FEE') {
    const nonFee = i.orderTotalCents - i.feeCents;
    const cumulativeFee = Math.max(0, Math.min(i.feeCents, i.alreadyRefundedCents + i.refundCents - nonFee));
    portion = Math.max(0, cumulativeFee - i.alreadyFeeRefundedCents);
    if (requested !== undefined && requested !== portion) {
      return fail(`Under the REFUND_FEE policy the platform-fee portion of this refund is ${money(portion)} (goods and delivery are refunded first)`);
    }
  } else {
    // MANUAL — explicit admin decision required
    if (requested === undefined) {
      return fail(
        `This order carries a platform fee of ${money(i.feeCents)}. State how much of this refund is the platform fee (0 to retain it)`,
      );
    }
    portion = requested;
  }
  if (portion > i.refundCents) return fail('The platform-fee portion cannot exceed the refund amount');
  if (portion > remainingFee) {
    return fail(`Only ${money(remainingFee)} of the platform fee is still refundable`);
  }
  return { feeCents: portion };
}
