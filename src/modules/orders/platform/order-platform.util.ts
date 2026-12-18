// PHASE 11EE — unified order identity. PURE (no imports) so it is unit-testable with plain node.
// One order, on any platform, is identified by FOUR things that are always kept apart:
//   platformName     which platform it came from ("Bikubuy", "Daraz", "Facebook shop" ...)
//   platformOrderId  that platform's own order id (for Bikubuy: the internal order number)
//   orderNumber      Bikubuy's internal order number (unique)
//   externalOrderNumber  the order number text typed/kept from outside, when there is one

export const BIKUBUY_PLATFORM_KEY = 'bikubuy';
export const BIKUBUY_PLATFORM_NAME = 'Bikubuy';
export const PLATFORM_NAME_MAX = 60;
export const PLATFORM_ORDER_ID_MAX = 120;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Display form of a platform name: trimmed, inner whitespace collapsed to single spaces. '' when unusable. */
export function cleanPlatformName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  // a pasted TAB is just whitespace; any other control character (newline, NUL, ...) makes the name unusable
  const text = raw.replace(/\t/g, ' ');
  if (CONTROL_CHARS.test(text)) return '';
  return text.replace(/\s+/g, ' ').trim().slice(0, PLATFORM_NAME_MAX);
}

/**
 * Identity key of a platform: "Daraz", " daraz ", "DARAZ" and "Da  raz"-style spacing variants must collapse to ONE
 * key, otherwise the same external order could be created once per spelling. Lower-case, words joined by '-'.
 */
export function normalizePlatformKey(raw: unknown): string {
  const name = cleanPlatformName(raw);
  if (!name) return '';
  return name.toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
}

/** A platform's own order id: trimmed, case PRESERVED (marketplace ids can be case-sensitive). '' when unusable. */
export function normalizePlatformOrderId(raw: unknown): string {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const v = String(raw).trim();
  if (!v || CONTROL_CHARS.test(v)) return '';
  return v.slice(0, PLATFORM_ORDER_ID_MAX);
}

/** Stable single-string identity, used to spot duplicates inside one request / file. */
export function platformIdentityKey(platformName: unknown, platformOrderId: unknown): string {
  return `${normalizePlatformKey(platformName)}\u0000${normalizePlatformOrderId(platformOrderId)}`;
}

export interface IdentitySource {
  orderNumber?: string | null;
  externalOrderNumber?: string | null;
  importSource?: string | null;
  externalOrderId?: string | null;
  sourceName?: string | null;
  creationChannel?: string | null;
  platformId?: string | null;
  platformOrderId?: string | null;
}

export interface OrderIdentity {
  platformName: string;
  platformKey: string;
  platformOrderId: string;
  orderNumber: string;
  externalOrderNumber: string | null;
  kind: 'WEBSITE' | 'THIRD_PARTY';
  /** true when the identity is derived from legacy columns because platformId/platformOrderId were never stored. */
  derived: boolean;
}

const THIRD_PARTY_CHANNELS = ['CSV_IMPORT', 'THIRD_PARTY'];

/**
 * The unified identity of ANY order. Stored platform identity wins; older rows (NULL platformOrderId) are derived from the
 * columns that always carried it: third-party -> importSource + externalOrderId, Bikubuy storefront/admin -> "Bikubuy" +
 * orderNumber. Nothing is invented: an order with no usable platform id falls back to its internal order number.
 */
export function resolveOrderIdentity(o: IdentitySource): OrderIdentity {
  const orderNumber = o.orderNumber ?? '';
  const thirdParty = !!o.importSource || !!o.platformId || THIRD_PARTY_CHANNELS.includes(o.creationChannel ?? '');
  if (!thirdParty) {
    return {
      platformName: BIKUBUY_PLATFORM_NAME,
      platformKey: BIKUBUY_PLATFORM_KEY,
      platformOrderId: orderNumber,
      orderNumber,
      externalOrderNumber: o.externalOrderNumber ?? null,
      kind: 'WEBSITE',
      derived: true,
    };
  }
  const name = cleanPlatformName(o.importSource) || cleanPlatformName(o.sourceName) || 'Unknown platform';
  const stored = !!o.platformOrderId;
  return {
    platformName: name,
    platformKey: normalizePlatformKey(name),
    platformOrderId: o.platformOrderId || o.externalOrderId || orderNumber,
    orderNumber,
    externalOrderNumber: o.externalOrderNumber ?? null,
    kind: 'THIRD_PARTY',
    derived: !stored,
  };
}

export interface CourierSource {
  courierName?: string | null;
  courierConsignmentId?: string | null;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  courierStatus?: string | null;
  courierSyncedAt?: Date | string | null;
}

/** Courier-compatible fields as the API exposes them (all null until a courier phase fills them). */
export function courierView(o: CourierSource) {
  return {
    courierName: o.courierName ?? null,
    consignmentId: o.courierConsignmentId ?? null,
    trackingNumber: o.trackingNumber ?? null,
    trackingUrl: o.trackingUrl ?? null,
    courierStatus: o.courierStatus ?? null,
    syncedAt: o.courierSyncedAt ?? null,
  };
}

/** Adds `identity` (+ `courier`) to an order row without touching any existing key. */
export function withOrderIdentity<T extends IdentitySource & CourierSource & Record<string, any>>(row: T) {
  return { ...row, identity: resolveOrderIdentity(row), courier: courierView(row) };
}
