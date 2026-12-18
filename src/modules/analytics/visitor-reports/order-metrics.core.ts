export const PAID_REVENUE_EXCLUDED_ORDER_STATUSES = ["CANCELLED", "RETURNED", "REFUNDED", "FAILED_DELIVERY"] as const;
export const CONFIRMED_ORDER_STATUSES = ["CONFIRMED", "PROCESSING", "READY_TO_SHIP", "SHIPPED", "COMPLETED", "RETURNED", "REFUNDED", "FAILED_DELIVERY"] as const;
export const FULL_PAYMENT_STATUS = "PAID" as const;
export const PARTIAL_PAYMENT_STATUS = "PARTIALLY_PAID" as const;
export const REFUND_PAYMENT_STATUS = "REFUNDED" as const;

export interface OrderMetricFixture {
  status: string;
  paymentStatus: string;
  total: number | string;
  payments: Array<{ id: string; status: string; amount: number | string }>;
}

const cents = (value: number | string) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : 0;
};

/** Mirrors the payment ledger rules for focused tests; the report SQL applies the same statuses in PostgreSQL. */
export function netPaidCentsForOrder(order: OrderMetricFixture): number {
  if (PAID_REVENUE_EXCLUDED_ORDER_STATUSES.includes(order.status as typeof PAID_REVENUE_EXCLUDED_ORDER_STATUSES[number])) return 0;
  if (order.paymentStatus !== FULL_PAYMENT_STATUS && order.paymentStatus !== PARTIAL_PAYMENT_STATUS) return 0;
  const total = cents(order.total);
  const seen = new Set<string>();
  let received = 0;
  let refunded = 0;
  for (const payment of order.payments) {
    if (seen.has(payment.id)) continue;
    seen.add(payment.id);
    const amount = cents(payment.amount);
    if (payment.status === FULL_PAYMENT_STATUS) received += amount;
    else if (payment.status === PARTIAL_PAYMENT_STATUS && amount < total) received += amount;
    else if (payment.status === REFUND_PAYMENT_STATUS) refunded += amount;
  }
  return Math.max(0, Math.min(total, received - refunded));
}

export function calculateOrderMetricsForFixtures(orders: OrderMetricFixture[]) {
  let paid = 0;
  let partiallyPaid = 0;
  let paidRevenueCents = 0;
  for (const order of orders) {
    const net = netPaidCentsForOrder(order);
    if (order.paymentStatus === FULL_PAYMENT_STATUS && net > 0) paid += 1;
    if (order.paymentStatus === PARTIAL_PAYMENT_STATUS && net > 0) partiallyPaid += 1;
    paidRevenueCents += net;
  }
  return {
    created: orders.length,
    confirmed: orders.filter((order) => CONFIRMED_ORDER_STATUSES.includes(order.status as typeof CONFIRMED_ORDER_STATUSES[number])).length,
    paid,
    partiallyPaid,
    paidRevenue: paidRevenueCents / 100,
  };
}
