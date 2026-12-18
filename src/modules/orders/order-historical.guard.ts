import { ConflictException } from '@nestjs/common';
import { HISTORICAL_ORDER_READ_ONLY_CODE, historicalOrderReadOnlyMessage, resolveIsHistoricalOrder } from './order-historical.util';
import type { HistoricalGuardDb } from './order-historical.util';

/**
 * Throws 409 HISTORICAL_ORDER_READ_ONLY when `order` is a historical imported order (exact reserved importSource, or a first-build
 * `legacy-*` order confirmed by its historical import-row link; see order-historical.util.ts). Any other order, including an unrelated
 * third-party order whose importSource merely starts with `legacy-`, is untouched.
 */
export async function assertNotHistoricalOrder(
  order: { id?: string | null; importSource?: string | null; orderNumber?: string | null } | null | undefined,
  db?: HistoricalGuardDb | null,
): Promise<void> {
  if (await resolveIsHistoricalOrder(order, db)) {
    throw new ConflictException({ code: HISTORICAL_ORDER_READ_ONLY_CODE, message: historicalOrderReadOnlyMessage(order?.orderNumber) });
  }
}
