// MINI PHASE 05 - Customer Order History. PURE core (no Nest / Prisma imports): the rules live here and run under plain
// `node --test` against a fake store; customer-order-history.service.ts plugs the real Prisma store into it.
//
// WHO IS "THE SAME CUSTOMER"?  Starting from one anchor order, an order belongs to the customer when
//   - it carries the SAME REGISTERED ACCOUNT (customerId), or
//   - it carries the SAME PHONE NUMBER in canonical form (orderPhoneKey: 01712-345678 == +8801712345678).
// The customer NAME is never used to match (two people can share a name; one person can type it two ways).
// Every returned order says WHY it matched (ACCOUNT / PHONE / ACCOUNT_AND_PHONE), so a reviewer can see the basis.
//
// VISIBILITY: exactly the All Orders list - live orders only (soft-deleted and offloaded orders are never listed or counted).
// The permission (orders.view) is enforced by the controller; the visibility is enforced by the store (see the service).

import { orderPhoneKey } from './customer-phone-key';

export const HISTORY_DEFAULT_PAGE_SIZE = 10;
export const HISTORY_MAX_PAGE_SIZE = 100;
/**
 * Upper bound of orders the paginated DETAIL LIST can reach for ONE customer. It never limits the summary totals: those are
 * exact database aggregates over the whole identity (see HistoryStore.countByStatus). `truncated` = the customer has more
 * orders than this, i.e. only the most recent HISTORY_MATCH_CAP are browsable in the table.
 */
export const HISTORY_MATCH_CAP = 5000;

export const ORDER_STATUS_VALUES = [
  'PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY',
] as const;
export const PAYMENT_STATUS_VALUES = ['UNPAID', 'PAID', 'PARTIALLY_PAID', 'REFUNDED', 'FAILED'] as const;
const IN_PROGRESS = ['PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED'] as const;

export type CustomerMatch = 'ACCOUNT' | 'PHONE' | 'ACCOUNT_AND_PHONE' | 'THIS_ORDER_ONLY';
export type MatchFilter = 'account' | 'phone';

export class CustomerHistoryError extends Error {
  readonly code: 'NOT_FOUND' | 'BAD_REQUEST';
  constructor(code: 'NOT_FOUND' | 'BAD_REQUEST', message: string) {
    super(message);
    this.name = 'CustomerHistoryError';
    this.code = code;
  }
}

export interface HistoryAnchor {
  id: string;
  orderNumber: string;
  customerId: string | null;
  customerName: string;
  customerPhone: string;
}

export interface MatchedOrder {
  id: string;
  byAccount: boolean;
  byPhone: boolean;
}

export interface HistoryQuery {
  page?: number | string;
  limit?: number | string;
  search?: string;
  status?: string;
  paymentStatus?: string;
  dateFrom?: string;
  dateTo?: string;
  platform?: string;
  /** Narrow to the orders that matched by the registered account only, or by phone only. */
  match?: string;
  sortBy?: string;
  sortOrder?: string;
}

export interface PageRequest {
  ids: string[];
  query: { search?: string; status?: string; paymentStatus?: string; dateFrom?: string; dateTo?: string; platform?: string; sortBy?: string; sortOrder?: string };
  skip: number;
  take: number;
}

/** What the core needs from the database. The Prisma implementation applies the shared list visibility rules to every call. */
export interface HistoryStore {
  /** A LIVE (not deleted, not offloaded) order by id or order number; null otherwise - same rule as GET /orders/:id. */
  findAnchor(idOrNumber: string): Promise<HistoryAnchor | null>;
  /** Live orders sharing the account or the phone key, newest first, at most `limit` rows. */
  findMatches(args: { customerId: string | null; phoneKey: string | null; limit: number }): Promise<MatchedOrder[]>;
  /** One page of the matched orders after the user's filters, plus the filtered total. */
  findPage(req: PageRequest): Promise<{ rows: Array<Record<string, any>>; total: number }>;
  /**
   * EXACT order count per OrderStatus over the WHOLE identity - a database GROUP BY on the same live-only, indexed predicates as
   * findMatches (account OR phone key), no id list, no cap. With no identity it counts the anchor order alone.
   */
  countByStatus(args: { anchorId: string; customerId: string | null; phoneKey: string | null }): Promise<Record<string, number>>;
}

export interface CustomerScope {
  basis: 'ACCOUNT_AND_PHONE' | 'ACCOUNT' | 'PHONE' | 'NONE';
}

const clean = (v: unknown, max = 100): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

/** WHO the customer is, from the anchor order (account and/or canonical phone). 404 when the anchor is not visible. */
export async function resolveCustomerIdentity(store: HistoryStore, idOrNumber: string) {
  const key = clean(idOrNumber, 120);
  const anchor = key ? await store.findAnchor(key) : null;
  if (!anchor) throw new CustomerHistoryError('NOT_FOUND', 'Order not found');
  const customerId = anchor.customerId || null;
  const phoneKey = orderPhoneKey(anchor.customerPhone);
  const basis: CustomerScope['basis'] = customerId && phoneKey ? 'ACCOUNT_AND_PHONE' : customerId ? 'ACCOUNT' : phoneKey ? 'PHONE' : 'NONE';
  return { anchor, customerId, phoneKey, basis };
}

type Identity = Awaited<ReturnType<typeof resolveCustomerIdentity>>;

/** Exact customer-wide totals (database aggregate, uncapped). `truncated` is derived from the exact total. */
async function exactTotals(store: HistoryStore, id: Identity) {
  const counts = await store.countByStatus({ anchorId: id.anchor.id, customerId: id.customerId, phoneKey: id.phoneKey });
  const totals = summarizeStatuses(counts);
  return { totals, truncated: totals.orders > HISTORY_MATCH_CAP };
}

/** Which live orders the DETAIL LIST can browse: the most recent HISTORY_MATCH_CAP of the identity (plus the anchor itself). */
async function resolveMatches(store: HistoryStore, id: Identity): Promise<MatchedOrder[]> {
  let matches: MatchedOrder[] = [];
  if (id.customerId || id.phoneKey) {
    const found = await store.findMatches({ customerId: id.customerId, phoneKey: id.phoneKey, limit: HISTORY_MATCH_CAP + 1 });
    matches = found.slice(0, HISTORY_MATCH_CAP);
  }
  // The anchor is always part of its own history (also when it has no usable identity at all, or the cap cut it off).
  if (!matches.some((m) => m.id === id.anchor.id)) matches.push({ id: id.anchor.id, byAccount: false, byPhone: false });
  return matches;
}

export function matchLabel(m: { byAccount: boolean; byPhone: boolean }): CustomerMatch {
  return m.byAccount && m.byPhone ? 'ACCOUNT_AND_PHONE' : m.byAccount ? 'ACCOUNT' : m.byPhone ? 'PHONE' : 'THIS_ORDER_ONLY';
}

export function summarizeStatuses(byStatus: Record<string, number>) {
  const n = (s: string) => Number(byStatus[s] ?? 0);
  const orders = Object.values(byStatus).reduce((a, b) => a + Number(b || 0), 0);
  return {
    orders,
    /** COMPLETED is shown as "Delivered" everywhere in the admin UI. */
    delivered: n('COMPLETED'),
    failedDelivery: n('FAILED_DELIVERY'),
    cancelled: n('CANCELLED'),
    returned: n('RETURNED'),
    refunded: n('REFUNDED'),
    inProgress: IN_PROGRESS.reduce((a, s) => a + n(s), 0),
  };
}

function summaryOf(id: Identity, exact: { totals: ReturnType<typeof summarizeStatuses>; truncated: boolean }) {
  return {
    anchorOrderId: id.anchor.id,
    customer: {
      name: id.anchor.customerName,
      phone: id.anchor.customerPhone,
      registered: !!id.anchor.customerId,
    },
    // how the customer was recognised - lets the UI explain the count ("matched by account and phone")
    identity: { basis: id.basis, phoneUsable: id.phoneKey !== null },
    // EXACT totals over the whole identity, independent of the list cap
    totals: exact.totals,
    // true = the customer has more orders than the detail list can browse; the totals are still exact
    truncated: exact.truncated,
    historyLimit: HISTORY_MATCH_CAP,
  };
}

/** The numbers behind "N Orders" on the Order Details page (one cheap call; same scope as the full history). */
export async function getCustomerOrderSummary(store: HistoryStore, idOrNumber: string) {
  const id = await resolveCustomerIdentity(store, idOrNumber);
  return summaryOf(id, await exactTotals(store, id)); // aggregate only: no order list is loaded for the count
}

function parsePositiveInt(v: unknown, fallback: number): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

/** A paged, filtered list of the customer's orders plus the customer-wide summary (which ignores the filters). */
export async function getCustomerOrderHistory(store: HistoryStore, idOrNumber: string, q: HistoryQuery = {}) {
  const status = clean(q.status);
  if (status && !(ORDER_STATUS_VALUES as readonly string[]).includes(status)) throw new CustomerHistoryError('BAD_REQUEST', 'Invalid status');
  const paymentStatus = clean(q.paymentStatus);
  if (paymentStatus && !(PAYMENT_STATUS_VALUES as readonly string[]).includes(paymentStatus)) {
    throw new CustomerHistoryError('BAD_REQUEST', 'Invalid paymentStatus');
  }
  const match = clean(q.match)?.toLowerCase();
  if (match && match !== 'account' && match !== 'phone') throw new CustomerHistoryError('BAD_REQUEST', 'Invalid match filter');

  const page = parsePositiveInt(q.page, 1);
  const limit = Math.min(HISTORY_MAX_PAGE_SIZE, parsePositiveInt(q.limit, HISTORY_DEFAULT_PAGE_SIZE));

  const identity = await resolveCustomerIdentity(store, idOrNumber);
  const matches = await resolveMatches(store, identity);
  const scope = { anchor: identity.anchor, phoneKey: identity.phoneKey };
  const byId = new Map(matches.map((m) => [m.id, m]));

  // "Matched by account / phone" narrows the set. It can only ever SHRINK it: a filter that cannot apply (no account on
  // this order, no usable phone) yields an empty list - never the whole history.
  const pool = match
    ? matches.filter((m) => (match === 'account' ? m.byAccount : m.byPhone))
    : matches;

  const [exact, pageResult] = await Promise.all([
    exactTotals(store, identity),
    pool.length
      ? store.findPage({
          ids: pool.map((m) => m.id),
          query: {
            search: clean(q.search),
            status,
            paymentStatus,
            dateFrom: clean(q.dateFrom, 40),
            dateTo: clean(q.dateTo, 40),
            platform: clean(q.platform, 80),
            sortBy: clean(q.sortBy, 20),
            sortOrder: q.sortOrder === 'asc' ? 'asc' : 'desc',
          },
          skip: (page - 1) * limit,
          take: limit,
        })
      : Promise.resolve({ rows: [] as Array<Record<string, any>>, total: 0 }),
  ]);

  const data = pageResult.rows.map((r) => {
    const m = byId.get(String(r.id)) ?? { id: String(r.id), byAccount: false, byPhone: false };
    return {
      ...r,
      matchedBy: matchLabel(m),
      isCurrentOrder: r.id === scope.anchor.id,
      // a different phone than the order this history was opened from: shown so "same customer, other number" is visible
      samePhoneAsCurrent: scope.phoneKey !== null && orderPhoneKey(r.customerPhone) === scope.phoneKey,
    };
  });

  return {
    data,
    meta: { total: pageResult.total, page, limit, totalPages: Math.ceil(pageResult.total / limit) },
    summary: summaryOf(identity, exact),
  };
}
