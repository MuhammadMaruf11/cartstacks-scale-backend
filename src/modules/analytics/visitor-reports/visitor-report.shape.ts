// PHASE 05A - pure response shaping (the arithmetic between SQL rows and the JSON the dashboard receives), unit-tested without a DB.
import { EVENT_KEYS, ratio, round1, toNum, type DataStatus } from './visitor-report.policy';

export interface OverviewRow { sessions: number; visitors: number; newVisitors: number; avgDuration: number | null; avgPages: number | null }

/** Counts are `null` (unavailable) - never 0 - when tracking had not started yet for the range. */
export function shapeOverview(row: OverviewRow | undefined, pageViews: number, status: DataStatus) {
  const na = status === 'tracking_not_started';
  const visitors = toNum(row?.visitors);
  const newV = Math.min(toNum(row?.newVisitors), visitors);
  return {
    visitors: na ? null : visitors,
    sessions: na ? null : toNum(row?.sessions),
    pageViews: na ? null : toNum(pageViews),
    newVisitors: na ? null : newV,
    // every visitor active in the range is either "new" (their first session started in the range) or "returning"
    returningVisitors: na ? null : visitors - newV,
    avgSessionDurationSeconds: na ? null : round1(row?.avgDuration),
    pagesPerSession: na ? null : round1(row?.avgPages),
  };
}

export function shapeCountries(rows: { key: string | null; sessions: unknown; visitors: unknown }[], totalSessions: number, top: number) {
  const known = rows.reduce((n, r) => n + toNum(r.sessions), 0);
  if (!rows.length) {
    return { available: false as const, items: [], unknownSessions: totalSessions, reason: 'No country data recorded (needs a CDN country header and VISITOR_TRACKING_TRUST_COUNTRY_HEADER=true)' };
  }
  return {
    available: true as const,
    items: rows.slice(0, top).map((r) => ({ country: r.key, sessions: toNum(r.sessions), visitors: toNum(r.visitors), share: ratio(toNum(r.sessions), totalSessions) })),
    unknownSessions: Math.max(0, totalSessions - known),
  };
}

/** one entry per tracked event type (0 = tracked, none happened). order_completed counts DISTINCT orders, not raw events. */
export function shapeEventTotals(rows: { type: string; events: unknown; sessions: unknown }[]) {
  const by = new Map(rows.map((r) => [r.type, r]));
  return EVENT_KEYS.map((type) => ({
    type,
    events: toNum(by.get(type)?.events),
    sessions: toNum(by.get(type)?.sessions),
  }));
}

export function shapeOrders(o: { created: unknown; confirmed: unknown; paid: unknown; partiallyPaid: unknown; paidRevenue: unknown }) {
  return {
    created: toNum(o.created),
    confirmed: toNum(o.confirmed),
    paid: toNum(o.paid),
    partiallyPaid: toNum(o.partiallyPaid),
    paidRevenue: toNum(o.paidRevenue),
  };
}

export function shapeFunnel(f: { viewed: unknown; carted: unknown; checkout: unknown; orderCreated: unknown }) {
  return {
    sessionsWithProductView: toNum(f.viewed),
    sessionsWithAddToCart: toNum(f.carted),
    sessionsWithCheckoutStarted: toNum(f.checkout),
    sessionsWithOrderCreatedSignal: toNum(f.orderCreated),
    checkoutToOrderCreatedSignalRate: ratio(toNum(f.orderCreated), toNum(f.checkout)),
  };
}

export function shapePopularPage(p: { path: string; views: unknown; sessions: unknown; measured: unknown; avgMs: number | null }) {
  const measured = toNum(p.measured);
  return {
    path: p.path,
    pageViews: toNum(p.views),
    sessions: toNum(p.sessions),
    avgActiveSeconds: measured > 0 ? round1((p.avgMs ?? 0) / 1000) : null, // null = never measured, NOT zero seconds
    measuredViews: measured,
  };
}
