// MINI PHASE 14A - pure rules for product analytics (no database, no framework) so every rule is unit-testable.
// The written version of these rules lives in docs/14A-product-analytics.md.
import { createHash } from 'node:crypto';

// ------------------------------------------------------------------ events

export const PRODUCT_EVENT_TYPES = ['VIEW', 'CLICK', 'ADD_TO_CART'] as const;
export type ProductEventTypeName = (typeof PRODUCT_EVENT_TYPES)[number];

export const isProductEventType = (v: unknown): v is ProductEventTypeName =>
  typeof v === 'string' && (PRODUCT_EVENT_TYPES as readonly string[]).includes(v);

/**
 * De-duplication window per event type. The same (type, session, product, variation) is recorded at most once per window.
 *  VIEW         30 min  one visitor reading one product page counts once per visit, however often it re-renders / refreshes.
 *  CLICK        10 s    double clicks and beacon retries only; a real second click later still counts.
 *  ADD_TO_CART  3 s     double fire / double tap only; deliberately short so a customer who really adds twice is counted twice.
 */
export const EVENT_DEDUPE_WINDOW_MS: Record<ProductEventTypeName, number> = {
  VIEW: 30 * 60_000,
  CLICK: 10_000,
  ADD_TO_CART: 3_000,
};

export interface DedupeInput {
  type: ProductEventTypeName;
  sessionId: string;
  productId: string;
  productVariationId?: string | null;
  now: Date;
}

/**
 * The unique key of an event: sha256 of (type, session, product, variation, time bucket), 64 hex chars. The database has a
 * UNIQUE index on it, so concurrent duplicates cannot both insert. A burst that straddles a bucket boundary can count twice
 * (at most 2 per window): accepted, documented, and far smaller than the inflation it prevents.
 */
export function buildDedupeKey(i: DedupeInput): string {
  const bucket = Math.floor(i.now.getTime() / EVENT_DEDUPE_WINDOW_MS[i.type]);
  return createHash('sha256')
    .update([i.type, i.sessionId, i.productId, i.productVariationId ?? '-', bucket].join('|'))
    .digest('hex');
}

/** Crawlers, preview fetchers and monitors are not shoppers. Conservative: obvious automation only. */
const BOT_UA = /(bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|monitor|uptime|headless|lighthouse|pingdom|curl\/|wget\/|python-requests|go-http-client)/i;
export const isAutomatedUserAgent = (ua: string | undefined | null): boolean => !!ua && BOT_UA.test(ua);

// ------------------------------------------------------------------ order / incomplete-order rules

/**
 * ORDERS CONTAINING THE PRODUCT. An order counts when it is not soft-deleted (deletedAt IS NULL) and its status is one of
 * these: the order is live demand or a completed sale.
 *
 * NOT counted: CANCELLED, RETURNED, FAILED_DELIVERY (the product went back to stock: see STOCK_RELEASED_STATUSES in
 * orders/order-stock-policy.util.ts) and REFUNDED (money returned; Reports already treats it as its own non-sale bucket).
 * One order counts once per product however many lines or units it has. Website and third-party orders both count.
 */
export const ORDERED_STATUSES = ['PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED'] as const;
export const NOT_ORDERED_STATUSES = ['CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY'] as const;

/**
 * INCOMPLETE ORDERS CONTAINING THE PRODUCT = incomplete-checkout attempts (IncompleteCheckout) that never became an order.
 * An attempt counts when ALL of these hold:
 *  - status is not COMPLETED (ACTIVE, EXPIRED, DISABLED and CLOSED all still mean "no order came out of it");
 *  - it was not closed as 'superseded' (a newer attempt by the same shopper carries the same cart: counting both would
 *    double count one shopper) or 'order_placed';
 *  - no order is linked to it (orderId IS NULL) and no order exists with idempotencyKey = attemptKey (an order placed a
 *    moment ago whose attempt the scheduler has not closed yet is already an order, not an incomplete one).
 * One attempt counts once per product however many lines it has. Contact details are never read.
 */
export const INCOMPLETE_EXCLUDED_CLOSED_REASONS = ['superseded', 'order_placed'] as const;

// ------------------------------------------------------------------ query inputs

export const MAX_RANGE_DAYS = 366;
export const DEFAULT_RANGE_DAYS = 30;
export const MAX_SUMMARY_PRODUCTS = 100;
const DAY = 86_400_000;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type RangeResult = { ok: true; from: Date; to: Date } | { ok: false; error: string };

/** [from, to): `to` is exclusive. A date-only `to` (YYYY-MM-DD) means the END of that day. Default: the last 30 days. */
export function resolveRange(fromRaw: unknown, toRaw: unknown, now: Date): RangeResult {
  const parse = (v: unknown, endOfDay: boolean): Date | null | undefined => {
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v !== 'string') return null;
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(v);
    const d = new Date(dateOnly ? `${v}T00:00:00.000Z` : v);
    if (Number.isNaN(d.getTime())) return null;
    return dateOnly && endOfDay ? new Date(d.getTime() + DAY) : d;
  };
  const to0 = parse(toRaw, true);
  const from0 = parse(fromRaw, false);
  if (to0 === null || from0 === null) return { ok: false, error: 'from/to must be valid ISO dates' };
  const to = to0 ?? now;
  const from = from0 ?? new Date(to.getTime() - DEFAULT_RANGE_DAYS * DAY);
  if (from.getTime() >= to.getTime()) return { ok: false, error: 'from must be before to' };
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * DAY) return { ok: false, error: `the range may not exceed ${MAX_RANGE_DAYS} days` };
  return { ok: true, from, to };
}

export type IdsResult = { ok: true; ids: string[] } | { ok: false; error: string };

/** Comma separated product ids: trimmed, de-duplicated (order kept), at most MAX_SUMMARY_PRODUCTS, each a plain id token. */
export function parseProductIds(raw: unknown): IdsResult {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'productIds is required' };
  const ids = [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
  if (!ids.length) return { ok: false, error: 'productIds is required' };
  if (ids.length > MAX_SUMMARY_PRODUCTS) return { ok: false, error: `at most ${MAX_SUMMARY_PRODUCTS} productIds per request` };
  if (ids.some((id) => !ID_RE.test(id))) return { ok: false, error: 'productIds contains an invalid id' };
  return { ok: true, ids };
}

// ------------------------------------------------------------------ result shaping

export interface ProductMetrics {
  /** VIEW events (product detail page views). */
  views: number;
  /** CLICK events (listing click-throughs). Reported separately: NEVER add to views (a click is usually followed by a view). */
  clicks: number;
  addToCart: number;
  incompleteOrders: number;
  orders: number;
}

export const emptyMetrics = (): ProductMetrics => ({ views: 0, clicks: 0, addToCart: 0, incompleteOrders: 0, orders: 0 });

export interface EventCountRow { key: string | null; type: ProductEventTypeName; count: number }
export interface CountRow { key: string | null; count: number }

const FIELD: Record<ProductEventTypeName, 'views' | 'clicks' | 'addToCart'> = { VIEW: 'views', CLICK: 'clicks', ADD_TO_CART: 'addToCart' };

/** Folds the three aggregations into one metrics map keyed by `key` (a product id, or a variation id / null). Counts are summed, never guessed. */
export function foldMetrics(events: EventCountRow[], incomplete: CountRow[], orders: CountRow[], seed: (string | null)[] = []): Map<string | null, ProductMetrics> {
  const out = new Map<string | null, ProductMetrics>();
  const get = (k: string | null) => {
    let m = out.get(k);
    if (!m) out.set(k, (m = emptyMetrics()));
    return m;
  };
  seed.forEach(get);
  for (const e of events) if (isProductEventType(e.type)) get(e.key)[FIELD[e.type]] += Number(e.count) || 0;
  for (const r of incomplete) get(r.key).incompleteOrders += Number(r.count) || 0;
  for (const r of orders) get(r.key).orders += Number(r.count) || 0;
  return out;
}
