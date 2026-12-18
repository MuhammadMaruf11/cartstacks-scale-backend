// PHASE 05A - read-only aggregate SQL over the Phase 04 analytics_* tables. Rules:
//  * every query is bounded by a time window on an indexed column (startedAt / viewedAt / occurredAt) with BOUND parameters;
//  * the only interpolated text is a column name from a fixed whitelist (never request input);
//  * counts are cast ::int in SQL and everything is aggregated by PostgreSQL: no row-level data (visitor / session / user ids,
//    keys, titles) is ever selected into a response; ids are used only inside COUNT(DISTINCT ...).
// The legacy PageViewEvent table is NOT read here except for ONE informational count (see legacyPageViewsBefore).
import { Prisma } from '@prisma/client';
import {
  CONFIRMED_ORDER_STATUSES,
  FULL_PAYMENT_STATUS,
  PAID_REVENUE_EXCLUDED_ORDER_STATUSES,
  PARTIAL_PAYMENT_STATUS,
  REFUND_PAYMENT_STATUS,
} from './order-metrics.core';

export interface Db {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}
export interface Window { from: Date; to: Date }

/** Apply a transaction-local PostgreSQL timeout using a bind-safe function call (SET does not reliably accept bind params). */
export async function applyStatementTimeout(db: Db, timeoutMs: number): Promise<void> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new Error('invalid report statement timeout');
  await db.$queryRaw(Prisma.sql`SELECT set_config('statement_timeout', ${`${timeoutMs}ms`}, true)`);
}

const SESSION_GROUP_COLUMNS = ['channel', 'deviceType', 'browser', 'os', 'country'] as const;
export type SessionGroupColumn = (typeof SESSION_GROUP_COLUMNS)[number];
const SESSION_PATH_COLUMNS = ['landingPath', 'exitPath'] as const;
export type SessionPathColumn = (typeof SESSION_PATH_COLUMNS)[number];

const col = (name: string, allowed: readonly string[]) => {
  if (!allowed.includes(name)) throw new Error(`column not allowed: ${name}`);
  return Prisma.raw(`"${name}"`);
};

const SESSIONS_IN = (w: Window) => Prisma.sql`"startedAt" >= ${w.from} AND "startedAt" < ${w.to}`;

// ------------------------------------------------------------------ coverage

export async function firstSessionAt(db: Db): Promise<Date | null> {
  const r = await db.$queryRaw<{ first: Date | null }[]>(Prisma.sql`SELECT MIN("startedAt") AS "first" FROM "analytics_sessions"`);
  return r[0]?.first ?? null;
}

/** INFORMATIONAL ONLY: legacy page views recorded BEFORE the first Phase 04 session. Never added to any total. */
export async function legacyPageViewsBefore(db: Db, w: Window, firstSession: Date | null): Promise<number> {
  const end = firstSession && firstSession < w.to ? firstSession : w.to;
  if (end <= w.from) return 0;
  const r = await db.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT COUNT(*)::int AS n FROM "page_view_events" WHERE "createdAt" >= ${w.from} AND "createdAt" < ${end}`);
  return r[0]?.n ?? 0;
}

// ------------------------------------------------------------------ overview

export async function overviewTotals(db: Db, w: Window) {
  const r = await db.$queryRaw<
    { sessions: number; visitors: number; newVisitors: number; avgDuration: number | null; avgPages: number | null }[]
  >(Prisma.sql`
    SELECT COUNT(*)::int AS "sessions",
           COUNT(DISTINCT "visitorId")::int AS "visitors",
           COUNT(DISTINCT "visitorId") FILTER (WHERE "isNewVisitor")::int AS "newVisitors",
           (AVG("durationSeconds") FILTER (WHERE "pageViewCount" > 0))::float8 AS "avgDuration",
           (AVG("pageViewCount") FILTER (WHERE "pageViewCount" > 0))::float8 AS "avgPages"
    FROM "analytics_sessions" WHERE ${SESSIONS_IN(w)}`);
  return r[0];
}

export async function pageViewTotal(db: Db, w: Window): Promise<number> {
  const r = await db.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT COUNT(*)::int AS n FROM "analytics_page_views" WHERE "viewedAt" >= ${w.from} AND "viewedAt" < ${w.to}`);
  return r[0]?.n ?? 0;
}

// Day buckets are Dhaka days: UTC timestamp + 6 h, then formatted as a date (Bangladesh has no DST).
export async function dailySessions(db: Db, w: Window) {
  return db.$queryRaw<{ day: string; sessions: number; visitors: number }[]>(Prisma.sql`
    SELECT to_char("startedAt" + interval '6 hours', 'YYYY-MM-DD') AS "day", COUNT(*)::int AS "sessions", COUNT(DISTINCT "visitorId")::int AS "visitors"
    FROM "analytics_sessions" WHERE ${SESSIONS_IN(w)} GROUP BY 1 ORDER BY 1`);
}
export async function dailyPageViews(db: Db, w: Window) {
  return db.$queryRaw<{ day: string; pageViews: number }[]>(Prisma.sql`
    SELECT to_char("viewedAt" + interval '6 hours', 'YYYY-MM-DD') AS "day", COUNT(*)::int AS "pageViews"
    FROM "analytics_page_views" WHERE "viewedAt" >= ${w.from} AND "viewedAt" < ${w.to} GROUP BY 1 ORDER BY 1`);
}

// ------------------------------------------------------------------ traffic / audience

/** sessions + distinct visitors grouped by one whitelisted session column */
export async function sessionsBy(db: Db, w: Window, column: SessionGroupColumn, opts: { limit?: number; nonNull?: boolean } = {}) {
  const c = col(column, SESSION_GROUP_COLUMNS);
  return db.$queryRaw<{ key: string | null; sessions: number; visitors: number }[]>(Prisma.sql`
    SELECT ${c} AS "key", COUNT(*)::int AS "sessions", COUNT(DISTINCT "visitorId")::int AS "visitors"
    FROM "analytics_sessions" WHERE ${SESSIONS_IN(w)} ${opts.nonNull ? Prisma.sql`AND ${c} IS NOT NULL` : Prisma.empty}
    GROUP BY ${c} ORDER BY "sessions" DESC, "key" ASC ${opts.limit ? Prisma.sql`LIMIT ${opts.limit}` : Prisma.empty}`);
}

export async function referrerDomains(db: Db, w: Window, limit: number, offset: number) {
  const rows = await db.$queryRaw<{ domain: string; sessions: number; visitors: number }[]>(Prisma.sql`
    SELECT "referrerDomain" AS "domain", COUNT(*)::int AS "sessions", COUNT(DISTINCT "visitorId")::int AS "visitors"
    FROM "analytics_sessions" WHERE ${SESSIONS_IN(w)} AND "referrerDomain" IS NOT NULL
    GROUP BY "referrerDomain" ORDER BY "sessions" DESC, "domain" ASC LIMIT ${limit} OFFSET ${offset}`);
  const t = await db.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT COUNT(DISTINCT "referrerDomain")::int AS n FROM "analytics_sessions" WHERE ${SESSIONS_IN(w)} AND "referrerDomain" IS NOT NULL`);
  return { rows, total: t[0]?.n ?? 0 };
}

export async function campaigns(db: Db, w: Window, limit: number) {
  return db.$queryRaw<{ source: string | null; medium: string | null; campaign: string | null; sessions: number; visitors: number }[]>(Prisma.sql`
    SELECT "utmSource" AS "source", "utmMedium" AS "medium", "utmCampaign" AS "campaign", COUNT(*)::int AS "sessions", COUNT(DISTINCT "visitorId")::int AS "visitors"
    FROM "analytics_sessions" WHERE ${SESSIONS_IN(w)} AND "channel" = 'campaign'
    GROUP BY "utmSource", "utmMedium", "utmCampaign" ORDER BY "sessions" DESC, "campaign" ASC LIMIT ${limit}`);
}

// ------------------------------------------------------------------ pages

export async function popularPages(db: Db, w: Window, limit: number, offset: number) {
  const rows = await db.$queryRaw<{ path: string; views: number; sessions: number; measured: number; avgMs: number | null }[]>(Prisma.sql`
    SELECT "path", COUNT(*)::int AS "views", COUNT(DISTINCT "sessionId")::int AS "sessions",
           (COUNT(*) FILTER (WHERE "durationMs" > 0))::int AS "measured",
           (AVG("durationMs") FILTER (WHERE "durationMs" > 0))::float8 AS "avgMs"
    FROM "analytics_page_views" WHERE "viewedAt" >= ${w.from} AND "viewedAt" < ${w.to}
    GROUP BY "path" ORDER BY "views" DESC, "path" ASC LIMIT ${limit} OFFSET ${offset}`);
  const t = await db.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT COUNT(DISTINCT "path")::int AS n FROM "analytics_page_views" WHERE "viewedAt" >= ${w.from} AND "viewedAt" < ${w.to}`);
  return { rows, total: t[0]?.n ?? 0 };
}

/** landing (landingPath) or exit (exitPath) pages: one row per path, counted per SESSION */
export async function entryExitPages(db: Db, w: Window, column: SessionPathColumn, limit: number, offset: number) {
  const c = col(column, SESSION_PATH_COLUMNS);
  const rows = await db.$queryRaw<{ path: string; sessions: number; visitors: number; avgDuration: number | null }[]>(Prisma.sql`
    SELECT ${c} AS "path", COUNT(*)::int AS "sessions", COUNT(DISTINCT "visitorId")::int AS "visitors", AVG("durationSeconds")::float8 AS "avgDuration"
    FROM "analytics_sessions" WHERE ${SESSIONS_IN(w)} AND ${c} IS NOT NULL
    GROUP BY ${c} ORDER BY "sessions" DESC, "path" ASC LIMIT ${limit} OFFSET ${offset}`);
  const t = await db.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT COUNT(DISTINCT ${c})::int AS n FROM "analytics_sessions" WHERE ${SESSIONS_IN(w)} AND ${c} IS NOT NULL`);
  return { rows, total: t[0]?.n ?? 0 };
}

// ------------------------------------------------------------------ events

const EVENTS_IN = (w: Window) => Prisma.sql`"occurredAt" >= ${w.from} AND "occurredAt" < ${w.to}`;

export async function eventTotals(db: Db, w: Window) {
  return db.$queryRaw<{ type: string; events: number; sessions: number }[]>(Prisma.sql`
    SELECT "type", COUNT(*)::int AS "events", COUNT(DISTINCT "sessionId")::int AS "sessions"
    FROM "analytics_events" WHERE ${EVENTS_IN(w)} GROUP BY "type"`);
}

/** Storewide order metrics for the order-created cohort, derived only from persisted orders and payment ledger rows. */
export async function orderMetrics(db: Db, w: Window) {
  const paymentStatuses = (values: readonly string[]) =>
    Prisma.join(values.map((value) => Prisma.sql`${value}::"PaymentStatus"`));
  const orderStatuses = (values: readonly string[]) =>
    Prisma.join(values.map((value) => Prisma.sql`${value}::"OrderStatus"`));
  const r = await db.$queryRaw<{ created: number; confirmed: number; paid: number; partiallyPaid: number; paidRevenue: number }[]>(Prisma.sql`
    WITH order_cohort AS (
      SELECT id, status, "paymentStatus", total
      FROM "orders"
      WHERE "createdAt" >= ${w.from} AND "createdAt" < ${w.to}
    ), payment_net AS (
      SELECT p."orderId",
             SUM(CASE
               WHEN p.status = ${FULL_PAYMENT_STATUS}::"PaymentStatus" THEN p.amount
               WHEN p.status = ${PARTIAL_PAYMENT_STATUS}::"PaymentStatus" AND p.amount < o.total THEN p.amount
               WHEN p.status = ${REFUND_PAYMENT_STATUS}::"PaymentStatus" THEN -p.amount
               ELSE 0
             END) AS net_paid
      FROM order_cohort o
      JOIN "payments" p ON p."orderId" = o.id
      GROUP BY p."orderId"
    )
    SELECT COUNT(*)::int AS "created",
           COUNT(*) FILTER (WHERE o.status IN (${orderStatuses(CONFIRMED_ORDER_STATUSES)}))::int AS "confirmed",
           COUNT(*) FILTER (WHERE o.status NOT IN (${orderStatuses(PAID_REVENUE_EXCLUDED_ORDER_STATUSES)})
             AND o."paymentStatus" = ${FULL_PAYMENT_STATUS}::"PaymentStatus" AND COALESCE(pn.net_paid, 0) > 0)::int AS "paid",
           COUNT(*) FILTER (WHERE o.status NOT IN (${orderStatuses(PAID_REVENUE_EXCLUDED_ORDER_STATUSES)})
             AND o."paymentStatus" = ${PARTIAL_PAYMENT_STATUS}::"PaymentStatus" AND COALESCE(pn.net_paid, 0) > 0)::int AS "partiallyPaid",
           ROUND(COALESCE(SUM(LEAST(o.total, GREATEST(COALESCE(pn.net_paid, 0), 0))) FILTER (
             WHERE o.status NOT IN (${orderStatuses(PAID_REVENUE_EXCLUDED_ORDER_STATUSES)})
               AND o."paymentStatus" IN (${paymentStatuses([FULL_PAYMENT_STATUS, PARTIAL_PAYMENT_STATUS])}) AND COALESCE(pn.net_paid, 0) > 0
           ), 0), 2)::float8 AS "paidRevenue"
    FROM order_cohort o
    LEFT JOIN payment_net pn ON pn."orderId" = o.id`);
  return r[0] ?? { created: 0, confirmed: 0, paid: 0, partiallyPaid: 0, paidRevenue: 0 };
}

export async function funnelSessions(db: Db, w: Window) {
  const r = await db.$queryRaw<{ viewed: number; carted: number; checkout: number; orderCreated: number }[]>(Prisma.sql`
    SELECT COUNT(DISTINCT "sessionId") FILTER (WHERE "type" = 'product_view')::int AS "viewed",
           COUNT(DISTINCT "sessionId") FILTER (WHERE "type" = 'add_to_cart')::int AS "carted",
           COUNT(DISTINCT "sessionId") FILTER (WHERE "type" = 'checkout_started')::int AS "checkout",
           COUNT(DISTINCT "sessionId") FILTER (WHERE "type" = 'order_created')::int AS "orderCreated"
    FROM "analytics_events" WHERE ${EVENTS_IN(w)}`);
  return r[0] ?? { viewed: 0, carted: 0, checkout: 0, orderCreated: 0 };
}

export async function topProducts(db: Db, w: Window, type: 'product_view' | 'product_click', limit: number) {
  return db.$queryRaw<{ productId: string; events: number; sessions: number }[]>(Prisma.sql`
    SELECT "properties"->>'productId' AS "productId", COUNT(*)::int AS "events", COUNT(DISTINCT "sessionId")::int AS "sessions"
    FROM "analytics_events" WHERE "type" = ${type} AND ${EVENTS_IN(w)} AND "properties"->>'productId' IS NOT NULL
    GROUP BY 1 ORDER BY "events" DESC, "productId" ASC LIMIT ${limit}`);
}

export async function topSearchTerms(db: Db, w: Window, limit: number) {
  return db.$queryRaw<{ term: string; searches: number; sessions: number; withResults: number; noResults: number; avgResults: number | null }[]>(Prisma.sql`
    SELECT ('length:' || COALESCE("properties"->>'termLength', 'unknown')) AS "term", COUNT(*)::int AS "searches", COUNT(DISTINCT "sessionId")::int AS "sessions",
           (COUNT(*) FILTER (WHERE "properties"->>'resultCount' IS NOT NULL))::int AS "withResults",
           (COUNT(*) FILTER (WHERE "properties"->>'resultCount' = '0'))::int AS "noResults",
           (AVG(("properties"->>'resultCount')::int) FILTER (WHERE "properties"->>'resultCount' IS NOT NULL))::float8 AS "avgResults"
    FROM "analytics_events" WHERE "type" = 'search' AND ${EVENTS_IN(w)} AND "properties"->>'termLength' IS NOT NULL
    GROUP BY 1 ORDER BY "searches" DESC, "term" ASC LIMIT ${limit}`);
}

export async function topBanners(db: Db, w: Window, limit: number) {
  return db.$queryRaw<{ placement: string | null; bannerId: string | null; clicks: number; sessions: number }[]>(Prisma.sql`
    SELECT "properties"->>'placement' AS "placement", "properties"->>'bannerId' AS "bannerId", COUNT(*)::int AS "clicks", COUNT(DISTINCT "sessionId")::int AS "sessions"
    FROM "analytics_events" WHERE "type" = 'banner_click' AND ${EVENTS_IN(w)}
    GROUP BY 1, 2 ORDER BY "clicks" DESC, "placement" ASC LIMIT ${limit}`);
}
