/**
 * RECOVERY ATTRIBUTION & REVENUE RULES — shared by Phase 10A and Phase 10B.
 *
 * 1. ATTRIBUTION (who may be credited with a recovered sale): only genuine Bikubuy
 *    STOREFRONT orders. An order created by an admin (createdById set), an imported
 *    order (importSource set) or one tagged with a third-party sourcePlatform is
 *    never credited, even when customer / phone / e-mail / products match.
 *    A storefront order carrying the attempt's own idempotency key is the
 *    strongest signal and is always a storefront order by construction.
 * 2. COMPLETION (closing a checkout/cart so no further reminder is sent) is NOT
 *    attribution: any real order by the customer closes it, even if it is later
 *    cancelled (the customer did place an order).
 * 3. REVENUE is computed LIVE from the linked order's CURRENT status, payment
 *    status and total, never from a snapshot taken at attribution time. The
 *    attribution itself (the link, counts, recoveredAt) is history and is kept.
 */
export const NON_REVENUE_ORDER_STATUSES = [
  'CANCELLED',
  'RETURNED',
  'REFUNDED',
  'FAILED_DELIVERY',
] as const;

/** Failed/refunded PAYMENT states. UNPAID (e.g. cash on delivery) is deliberately NOT here. */
export const NON_REVENUE_PAYMENT_STATUSES = ['FAILED', 'REFUNDED'] as const;

export function countsAsRevenue(o: {
  status: string;
  paymentStatus?: string | null;
}): boolean {
  return (
    !(NON_REVENUE_ORDER_STATUSES as readonly string[]).includes(o.status) &&
    !(NON_REVENUE_PAYMENT_STATUSES as readonly string[]).includes(
      String(o.paymentStatus ?? ''),
    )
  );
}

/** Prisma where-fragment form of countsAsRevenue (for Order aggregates). */
export function revenueOrderWhere() {
  return {
    status: { notIn: [...NON_REVENUE_ORDER_STATUSES] },
    paymentStatus: { notIn: [...NON_REVENUE_PAYMENT_STATUSES] },
  };
}

/** Prisma where-fragment: a genuine storefront order (see rule 1). */
export function storefrontOrderWhere() {
  return {
    createdById: null,
    importSource: null,
    OR: [{ sourcePlatform: null }, { sourcePlatform: 'BIKUBUY' }],
  };
}

/** In-memory form of storefrontOrderWhere (for policy functions). */
export function isStorefrontOrder(o: {
  createdById?: string | null;
  importSource?: string | null;
  sourcePlatform?: string | null;
}): boolean {
  return (
    !o.createdById &&
    !o.importSource &&
    (!o.sourcePlatform || o.sourcePlatform === 'BIKUBUY')
  );
}
