/**
 * PHASE 08A — "is this a historical (legacy-system) order?" Pure, no framework imports.
 *
 * Historical orders carry EXACTLY `importSource === HISTORICAL_IMPORT_SOURCE` (a reserved identifier, compared with strict equality,
 * never a prefix). The legacy system the order came from is kept in `externalOrderId` (`<sourceKey>:<legacy id>`), so the unique
 * (importSource, externalOrderId) index still separates legacy systems. They are read-only history: no edit, status / payment change,
 * item change, delete, bulk action or payment-ledger write may modify them. The historical import workflow only ever CREATES them.
 *
 * COMPATIBILITY: the first 08A build wrote `legacy-<sourceKey>` as importSource. That prefix alone proves nothing (an unrelated
 * third-party import may use it), so such an order counts as historical only when the database also shows it was written by a
 * historical import batch (an order_import_rows link in an adapter 'historical-legacy-v1' batch). See order-historical.guard.ts.
 */
export const HISTORICAL_IMPORT_SOURCE = 'bikubuy-historical-import';
/** The importSource prefix of the first 08A build. Used ONLY to decide whether a database look-up is needed, never to classify. */
export const LEGACY_COMPAT_SOURCE_PREFIX = 'legacy-';
export const HISTORICAL_ORDER_READ_ONLY_CODE = 'HISTORICAL_ORDER_READ_ONLY';

/** Exact match only. */
export function isHistoricalOrder(o: { importSource?: string | null } | null | undefined): boolean {
  return typeof o?.importSource === 'string' && o.importSource === HISTORICAL_IMPORT_SOURCE;
}

/** An order written by the first 08A build MAY look like this; only a DB link to a historical batch confirms it. */
export function isLegacyCompatCandidate(o: { importSource?: string | null } | null | undefined): boolean {
  return typeof o?.importSource === 'string' && o.importSource !== HISTORICAL_IMPORT_SOURCE && o.importSource.startsWith(LEGACY_COMPAT_SOURCE_PREFIX);
}

/** The only database access the compatibility check needs (a PrismaService or a transaction client). */
export interface HistoricalGuardDb {
  orderImportRow?: { findFirst(args: any): Promise<unknown> };
}

/**
 * Full classification. Exact reserved source -> true (no database access). A first-build `legacy-*` source -> true ONLY if an
 * order_import_rows row of an adapter 'historical-legacy-v1' batch points at the order. Everything else -> false.
 */
export async function resolveIsHistoricalOrder(
  order: { id?: string | null; importSource?: string | null } | null | undefined,
  db?: HistoricalGuardDb | null,
): Promise<boolean> {
  if (isHistoricalOrder(order)) return true;
  if (isLegacyCompatCandidate(order) && order?.id && db?.orderImportRow) {
    const link = await db.orderImportRow.findFirst({ where: { orderId: order.id, batch: { adapter: 'historical-legacy-v1' } }, select: { id: true } });
    return !!link;
  }
  return false;
}

/** Order.externalOrderId of a historical order: `<sourceKey>:<legacy order id>` (max 120 chars, the column width). */
export function historicalExternalId(sourceKey: string, legacyOrderId: string): string {
  return `${sourceKey}:${legacyOrderId}`;
}

export function historicalOrderReadOnlyMessage(orderNumber?: string | null): string {
  return `Order ${orderNumber ?? ''} is a historical imported order and is read-only; it cannot be edited, changed or deleted.`.replace('Order  is', 'This order is');
}
