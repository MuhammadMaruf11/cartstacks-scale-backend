// PLATFORM-FEE REFUND POLICY (explicit, configurable — never implicit).
//
// Order.total = subtotal - discount + delivery + platformFee, and the four
// parts are stored separately on the order, so what was paid for products,
// delivery and the fee is always identifiable. A refund can never exceed the
// money received (ledger rule I2, unchanged). On top of that, the owner
// configures what happens to the platform fee through the `platform_fee_refund_policy`
// site setting: { "policy": "MANUAL" | "RETAIN_FEE" | "REFUND_FEE" }.
//
//  MANUAL (default when the setting is missing/invalid — nothing is decided for
//    the owner): no fee-specific rule. An admin records any refund amount up to
//    the money received (so the fee is refunded only if the admin includes it).
//    The one-click order-level "Refunded" status, which would refund everything
//    received automatically, is refused for an order that carries a fee.
//  RETAIN_FEE: the fee is non-refundable. Total refunds are capped at
//    received - min(fee, received). The automatic order-level refund is refused
//    (the order is not fully refunded, so it cannot be marked REFUNDED); record the
//    refund amount in Payments.
//  REFUND_FEE: the fee is refundable; the cap is the money received and the
//    automatic order-level full refund is allowed (it refunds everything received,
//    including the fee).
//
// Orders with no fee (every order created before the fee existed, and admin-
// created orders) are not affected by the policy at all.
export type PlatformFeeRefundPolicy = 'MANUAL' | 'RETAIN_FEE' | 'REFUND_FEE';
export const REFUND_POLICY_SETTING_KEY = 'platform_fee_refund_policy';
export const DEFAULT_REFUND_POLICY: PlatformFeeRefundPolicy = 'MANUAL';

export function resolveRefundPolicy(settingValue: unknown): PlatformFeeRefundPolicy {
  const p = (settingValue as { policy?: unknown } | null | undefined)?.policy;
  return p === 'RETAIN_FEE' || p === 'REFUND_FEE' || p === 'MANUAL' ? p : DEFAULT_REFUND_POLICY;
}

/** Largest total refund (cents) the policy allows given the money received. */
export function maxRefundCents(args: {
  receivedCents: number;
  platformFeeCents: number;
  policy: PlatformFeeRefundPolicy;
}): number {
  const received = Math.max(0, args.receivedCents);
  if (args.policy === 'RETAIN_FEE') {
    return received - Math.min(Math.max(0, args.platformFeeCents), received);
  }
  return received;
}

/** Error text when a total refund exceeds what the policy allows, else null. */
export function refundPolicyViolation(args: {
  refundedCents: number;
  receivedCents: number;
  platformFeeCents: number;
  policy: PlatformFeeRefundPolicy;
}): string | null {
  const cap = maxRefundCents(args);
  if (args.refundedCents <= cap) return null;
  const fmt = (c: number) => `৳${(c / 100).toFixed(2)}`;
  return `Refund ${fmt(args.refundedCents)} exceeds the refundable amount ${fmt(cap)}: the platform fee ${fmt(Math.min(args.platformFeeCents, args.receivedCents))} is retained under the current refund policy (${args.policy})`;
}

/** Message for the automatic order-level refund on an order that carries a fee. */
export function autoRefundBlockedMessage(
  platformFeeCents: number,
  policy: PlatformFeeRefundPolicy,
): string | null {
  if (platformFeeCents <= 0 || policy === 'REFUND_FEE') return null;
  return (
    `This order includes a platform fee of ৳${(platformFeeCents / 100).toFixed(2)} and the refund policy is ${policy}, ` +
    'so it is not refunded automatically. Record the refund amount in Payments' +
    (policy === 'RETAIN_FEE' ? ' (the fee is retained and cannot be refunded)' : ' (any amount up to the money received)') +
    ', or set the platform_fee_refund_policy setting to REFUND_FEE.'
  );
}

