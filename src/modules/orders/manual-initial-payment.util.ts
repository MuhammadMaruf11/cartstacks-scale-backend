/**
 * Initial payment rules for admin-created COD orders. Kept dependency-free so
 * the exact validation can be tested without NestJS or a database.
 */
export function manualInitialPaymentError(
  status: string,
  amount: unknown,
  orderTotal?: unknown,
): string | null {
  if (status !== 'PARTIALLY_PAID') {
    return amount !== undefined && amount !== null
      ? 'paymentAmount is only valid for PARTIALLY_PAID orders'
      : null;
  }

  if (amount === undefined || amount === null) {
    return 'Enter the exact amount received for a partially paid order';
  }
  const received = Number(amount);
  if (!Number.isFinite(received) || received <= 0) {
    return 'Enter the exact amount received for a partially paid order';
  }

  if (orderTotal !== undefined) {
    const total = Number(orderTotal);
    if (!Number.isFinite(total) || received >= total) {
      return `A partial payment must be greater than zero and less than the order total (${total})`;
    }
  }

  return null;
}

export function resolveManualInitialPaymentAmount(
  status: string,
  amount: unknown,
  orderTotal: number,
): number {
  return status === 'PARTIALLY_PAID' ? Number(amount) : orderTotal;
}
