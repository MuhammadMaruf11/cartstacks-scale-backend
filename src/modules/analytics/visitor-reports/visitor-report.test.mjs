// Run with: npm run test:visitor-reports
// PHASE 05A. REAL  = runs the real policy + shaping code (date ranges, status, paging, arithmetic) with fixture rows.
//            SOURCE = source-contract checks (reads files) for what needs Nest / PostgreSQL to execute: guards, decorators and the SQL text.
//            The SQL itself was NOT executed (no PostgreSQL in the build environment) - see docs/05A-visitor-analytics-api.md.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  resolveReportRange, listReportDays, resolveDataStatus, resolvePage, resolveTopLimit, pageMeta, ratio, buildDailySeries, fillCategories,
  CHANNELS, DEVICE_TYPES, MAX_RANGE_DAYS, MAX_PAGE_SIZE, MAX_OFFSET, ReportQueryError,
} from './visitor-report.policy.ts';
import { shapeOverview, shapeCountries, shapeEventTotals, shapeOrders, shapeFunnel, shapePopularPage } from './visitor-report.shape.ts';
import { applyStatementTimeout } from './visitor-report.queries.ts';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const code = (s) => s.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
// 2027-03-10 15:30 UTC == 21:30 Dhaka, same calendar day
const NOW = new Date('2027-03-10T15:30:00.000Z');
const iso = (d) => d.toISOString();
const bad = (input, now = NOW) => assert.throws(() => resolveReportRange(input, now), ReportQueryError);

describe('REAL: date filtering (reporting timezone Asia/Dhaka, UTC storage)', () => {
  test('today = the Dhaka day, from Dhaka midnight (UTC 18:00 previous day)', () => {
    const r = resolveReportRange({ preset: 'today' }, NOW);
    assert.deepEqual([iso(r.from), iso(r.to), r.fromDate, r.toDate, r.days], ['2027-03-09T18:00:00.000Z', '2027-03-10T18:00:00.000Z', '2027-03-10', '2027-03-10', 1]);
    assert.deepEqual([r.timezone, r.utcOffset], ['Asia/Dhaka', '+06:00']);
  });
  test('after UTC midnight but before Dhaka midnight is still the same Dhaka day; after Dhaka midnight rolls over', () => {
    assert.equal(resolveReportRange({ preset: 'today' }, new Date('2027-03-10T17:59:59Z')).fromDate, '2027-03-10');
    assert.equal(resolveReportRange({ preset: 'today' }, new Date('2027-03-10T18:00:00Z')).fromDate, '2027-03-11');
    assert.equal(resolveReportRange({ preset: 'today' }, new Date('2027-03-10T02:00:00Z')).fromDate, '2027-03-10', 'UTC 02:00 is Dhaka 08:00 the same day');
  });
  test('yesterday', () => {
    const r = resolveReportRange({ preset: 'yesterday' }, NOW);
    assert.deepEqual([r.fromDate, r.toDate, iso(r.from), iso(r.to)], ['2027-03-09', '2027-03-09', '2027-03-08T18:00:00.000Z', '2027-03-09T18:00:00.000Z']);
  });
  test('last 7 / 30 / 90 days END TODAY and include it (N whole days)', () => {
    for (const [p, n] of [['last_7_days', 7], ['last_30_days', 30], ['last_90_days', 90]]) {
      const r = resolveReportRange({ preset: p }, NOW);
      assert.equal(r.days, n); assert.equal(r.toDate, '2027-03-10');
      assert.equal(r.to.getTime() - r.from.getTime(), n * 86_400_000);
    }
    assert.equal(resolveReportRange({ preset: 'last_7_days' }, NOW).fromDate, '2027-03-04');
  });
  test('default (no parameters) is last_7_days; from/to alone imply custom', () => {
    assert.equal(resolveReportRange({}, NOW).preset, 'last_7_days');
    assert.equal(resolveReportRange({ from: '2027-03-01', to: '2027-03-03' }, NOW).preset, 'custom');
  });
  test('custom range is inclusive on both ends', () => {
    const r = resolveReportRange({ preset: 'custom', from: '2027-03-01', to: '2027-03-03' }, NOW);
    assert.deepEqual([r.days, iso(r.from), iso(r.to)], [3, '2027-02-28T18:00:00.000Z', '2027-03-03T18:00:00.000Z']);
    assert.deepEqual(listReportDays(r), ['2027-03-01', '2027-03-02', '2027-03-03']);
    assert.equal(resolveReportRange({ from: '2027-03-05', to: '2027-03-05' }, NOW).days, 1);
  });
  test('a custom end in the future is cut back to today and flagged', () => {
    const r = resolveReportRange({ from: '2027-03-08', to: '2027-04-01' }, NOW);
    assert.deepEqual([r.toDate, r.clamped, r.days], ['2027-03-10', true, 3]);
    assert.equal(resolveReportRange({ from: '2027-03-08', to: '2027-03-10' }, NOW).clamped, false);
  });
  test('leap day and month / year boundaries', () => {
    const r = resolveReportRange({ from: '2028-02-28', to: '2028-03-01' }, new Date('2028-06-01T00:00:00Z'));
    assert.deepEqual(listReportDays(r), ['2028-02-28', '2028-02-29', '2028-03-01']);
    const y = resolveReportRange({ preset: 'last_7_days' }, new Date('2027-01-03T10:00:00Z'));
    assert.deepEqual([y.fromDate, y.toDate], ['2026-12-28', '2027-01-03']);
  });
  test('the window is always whole Dhaka days: the UTC instants are 18:00:00.000Z', () => {
    for (const p of ['today', 'yesterday', 'last_7_days', 'last_30_days', 'last_90_days']) {
      const r = resolveReportRange({ preset: p }, NOW);
      assert.equal(iso(r.from).slice(11), '18:00:00.000Z'); assert.equal(iso(r.to).slice(11), '18:00:00.000Z');
    }
  });
});

describe('REAL: invalid and large ranges', () => {
  test('rejects bad presets, formats, impossible dates, reversed and future-start ranges', () => {
    bad({ preset: 'last_year' });
    bad({ preset: 'custom' });
    bad({ preset: 'custom', from: '2027-03-01' });
    bad({ from: '01-03-2027', to: '2027-03-02' });
    bad({ from: '2027-02-30', to: '2027-03-02' });
    bad({ from: '2027-13-01', to: '2027-13-02' });
    bad({ from: '2027-03-05', to: '2027-03-01' });
    bad({ from: '2027-03-11', to: '2027-03-12' });
    bad({ from: '1999-01-01', to: '2027-03-01' });
    bad({ from: "2027-03-01'; DROP TABLE x;--", to: '2027-03-02' });
  });
  test('a preset cannot be combined with from/to', () => {
    bad({ preset: 'today', from: '2027-03-01', to: '2027-03-02' });
    bad({ preset: 'last_30_days', to: '2027-03-02' });
  });
  test('366 days is the cap: 366 ok, 367 rejected', () => {
    const ok = resolveReportRange({ from: '2026-03-10', to: '2027-03-10' }, NOW); // 366 days inclusive
    assert.equal(ok.days, 366); assert.equal(MAX_RANGE_DAYS, 366);
    bad({ from: '2026-03-09', to: '2027-03-10' });
    bad({ from: '2024-01-01', to: '2027-03-10' });
  });
  test('a maximal range still yields a bounded, zero-filled daily series', () => {
    const r = resolveReportRange({ from: '2026-03-10', to: '2027-03-10' }, NOW);
    const series = buildDailySeries(r, [], [], new Date('2026-01-01T00:00:00Z'));
    assert.equal(series.length, 366);
    assert.ok(series.every((d) => d.sessions === 0 && d.pageViews === 0));
  });
  test('paging and top-N limits are bounded', () => {
    assert.deepEqual(resolvePage(undefined, undefined), { page: 1, pageSize: 20, offset: 0 });
    assert.deepEqual(resolvePage('3', '50'), { page: 3, pageSize: 50, offset: 100 });
    for (const [p, s] of [[0, 20], [-1, 20], [1.5, 20], ['x', 20], [1, 0], [1, MAX_PAGE_SIZE + 1], [1, 'abc']]) assert.throws(() => resolvePage(p, s), ReportQueryError);
    assert.throws(() => resolvePage(Math.floor(MAX_OFFSET / 100) + 5, 100), ReportQueryError, 'deep paging is refused');
    assert.equal(resolveTopLimit(undefined), 10); assert.equal(resolveTopLimit('50'), 50);
    for (const v of [0, 51, 'x', 1.2]) assert.throws(() => resolveTopLimit(v), ReportQueryError);
    assert.deepEqual(pageMeta({ page: 2, pageSize: 20, offset: 20 }, 45), { page: 2, pageSize: 20, total: 45, totalPages: 3 });
    assert.equal(pageMeta({ page: 1, pageSize: 20, offset: 0 }, 0).totalPages, 1);
  });
});

describe('REAL: missing data is not zero', () => {
  const range = resolveReportRange({ from: '2027-03-01', to: '2027-03-10' }, NOW);
  const st = (first, has) => resolveDataStatus({ firstSessionAt: first ? new Date(first) : null, range, hasRowsInRange: has });
  test('status matrix', () => {
    assert.equal(st(null, false), 'tracking_not_started', 'nothing ever tracked');
    assert.equal(st('2027-03-10T18:00:00Z', false), 'tracking_not_started', 'tracking began after the range');
    assert.equal(st('2027-02-01T00:00:00Z', false), 'no_data_in_range', 'tracked, genuinely nothing');
    assert.equal(st('2027-02-01T00:00:00Z', true), 'ok');
    assert.equal(st('2027-03-05T00:00:00Z', true), 'partial_range', 'began inside the range');
    assert.equal(st('2027-03-05T00:00:00Z', false), 'partial_range');
  });
  test('overview: counts are null (not 0) before tracking, a real 0 when tracked-but-empty', () => {
    const empty = { sessions: 0, visitors: 0, newVisitors: 0, avgDuration: null, avgPages: null };
    const na = shapeOverview(empty, 0, 'tracking_not_started');
    assert.ok(Object.values(na).every((v) => v === null));
    const zero = shapeOverview(empty, 0, 'no_data_in_range');
    assert.deepEqual([zero.visitors, zero.sessions, zero.pageViews, zero.newVisitors, zero.returningVisitors], [0, 0, 0, 0, 0]);
    assert.equal(zero.avgSessionDurationSeconds, null, 'an average of nothing is unknown, not 0');
  });
  test('daily series: days before tracking are null, tracked quiet days are 0', () => {
    const r = resolveReportRange({ from: '2027-03-08', to: '2027-03-10' }, NOW);
    const first = new Date('2027-03-09T10:00:00Z'); // Dhaka 16:00 on the 9th
    const s = buildDailySeries(r, [{ day: '2027-03-09', sessions: 4, visitors: 3 }], [{ day: '2027-03-09', pageViews: 9 }], first);
    assert.deepEqual(s[0], { date: '2027-03-08', sessions: null, visitors: null, pageViews: null });
    assert.deepEqual(s[1], { date: '2027-03-09', sessions: 4, visitors: 3, pageViews: 9 });
    assert.deepEqual(s[2], { date: '2027-03-10', sessions: 0, visitors: 0, pageViews: 0 });
    assert.ok(buildDailySeries(r, [], [], null).every((d) => d.sessions === null));
  });
  test('rates with a zero denominator are null', () => {
    assert.equal(ratio(1, 0), null); assert.equal(ratio(0, 0), null); assert.equal(ratio(1, 4), 0.25); assert.equal(ratio(NaN, 3), null);
  });
});

describe('REAL: overview calculations and unique counting', () => {
  test('new + returning = visitors; returning derived, never negative', () => {
    const o = shapeOverview({ sessions: 120, visitors: 80, newVisitors: 50, avgDuration: 187.46, avgPages: 3.249 }, 390, 'ok');
    assert.deepEqual(o, { visitors: 80, sessions: 120, pageViews: 390, newVisitors: 50, returningVisitors: 30, avgSessionDurationSeconds: 187.5, pagesPerSession: 3.2 });
    assert.equal(o.newVisitors + o.returningVisitors, o.visitors);
    const odd = shapeOverview({ sessions: 5, visitors: 3, newVisitors: 9, avgDuration: 1, avgPages: 1 }, 5, 'ok');
    assert.equal(odd.returningVisitors, 0); assert.ok(odd.newVisitors <= odd.visitors, 'new can never exceed unique visitors');
  });
  test('visitors <= sessions in realistic data and bigint driver values are coerced', () => {
    const o = shapeOverview({ sessions: 10n, visitors: '7', newVisitors: 4, avgDuration: null, avgPages: null }, 12n, 'ok');
    assert.deepEqual([o.sessions, o.visitors, o.pageViews, o.returningVisitors], [10, 7, 12, 3]);
  });
});

describe('REAL: traffic source and audience aggregation', () => {
  test('all four channels are always listed; zero channels are 0; shares add up', () => {
    const rows = [{ key: 'organic', sessions: 30, visitors: 25 }, { key: 'direct', sessions: 50, visitors: 40 }, { key: 'campaign', sessions: 20, visitors: 18 }];
    const c = fillCategories(rows, CHANNELS, 100);
    assert.deepEqual(c.map((x) => x.key), ['direct', 'organic', 'campaign', 'referral']);
    assert.equal(c.find((x) => x.key === 'referral').sessions, 0);
    assert.equal(c.reduce((n, x) => n + x.sessions, 0), 100);
    assert.equal(c.find((x) => x.key === 'direct').share, 0.5);
  });
  test('unexpected values are kept (totals reconcile) and null becomes "unknown"', () => {
    const c = fillCategories([{ key: null, sessions: 2, visitors: 2 }, { key: 'weird', sessions: 1, visitors: 1 }], DEVICE_TYPES, 3);
    assert.equal(c.reduce((n, x) => n + x.sessions, 0), 3);
    assert.ok(c.some((x) => x.key === 'unknown'));
  });
  test('empty dataset: categories at 0, shares null', () => {
    const c = fillCategories([], CHANNELS, 0);
    assert.equal(c.length, 4); assert.ok(c.every((x) => x.sessions === 0 && x.share === null));
  });
  test('countries: unavailable (not zero) when none recorded; unknown tracked separately otherwise', () => {
    const none = shapeCountries([], 40, 10);
    assert.deepEqual([none.available, none.items.length, none.unknownSessions], [false, 0, 40]);
    const some = shapeCountries([{ key: 'BD', sessions: 30, visitors: 20 }, { key: 'US', sessions: 5, visitors: 5 }], 40, 1);
    assert.deepEqual([some.available, some.items.length, some.unknownSessions, some.items[0].share], [true, 1, 5, 0.75]);
  });
});

describe('REAL: page and event aggregation', () => {
  test('average active time is null (not 0) when no view was measured; seconds otherwise', () => {
    assert.equal(shapePopularPage({ path: '/a', views: 4, sessions: 3, measured: 0, avgMs: null }).avgActiveSeconds, null);
    assert.deepEqual(shapePopularPage({ path: '/b', views: 10, sessions: 8, measured: 6, avgMs: 42_350 }), { path: '/b', pageViews: 10, sessions: 8, avgActiveSeconds: 42.4, measuredViews: 6 });
  });
  test('every event type is listed; browser order signals remain action counts, not payment proof', () => {
    const t = shapeEventTotals([{ type: 'order_created', events: 7, sessions: 5 }, { type: 'search', events: 12, sessions: 9 }]);
    assert.equal(t.length, 14);
    for (const type of ['product_compare', 'scroll_depth', 'outbound_click', 'cta_click']) assert.ok(t.some((item) => item.type === type));
    assert.equal(t.find((x) => x.type === 'order_created').events, 7);
    assert.equal(t.find((x) => x.type === 'search').events, 12);
    assert.equal(t.find((x) => x.type === 'banner_click').events, 0);
  });
  test('order metrics keep created, confirmed, full/partial paid and ledger revenue separate', () => {
    assert.deepEqual(shapeOrders({ created: 4, confirmed: 2, paid: 1, partiallyPaid: 1, paidRevenue: 725.5 }), { created: 4, confirmed: 2, paid: 1, partiallyPaid: 1, paidRevenue: 725.5 });
    assert.deepEqual(shapeOrders({ created: 0, confirmed: 0, paid: 0, partiallyPaid: 0, paidRevenue: 0 }), { created: 0, confirmed: 0, paid: 0, partiallyPaid: 0, paidRevenue: 0 });
  });
  test('funnel conversion is null with no checkouts', () => {
    assert.equal(shapeFunnel({ viewed: 10, carted: 4, checkout: 0, orderCreated: 0 }).checkoutToOrderCreatedSignalRate, null);
    const funnel = shapeFunnel({ viewed: 10, carted: 4, checkout: 4, orderCreated: 1 });
    assert.equal(funnel.sessionsWithOrderCreatedSignal, 1);
    assert.equal(funnel.checkoutToOrderCreatedSignalRate, 0.25);
  });
});

describe('SOURCE: permission enforcement and read-only', () => {
  const controller = read('./visitor-report.controller.ts');
  const c = code(controller);
  test('every route requires visitor_analytics.view, behind JWT and a back-office role', () => {
    const gets = c.match(/@Get\(/g) ?? [];
    const perms = c.match(/@RequirePermissions\('visitor_analytics\.view'\)/g) ?? [];
    assert.equal(gets.length, 7); assert.equal(perms.length, gets.length, 'a route without the permission would be open to any admin token');
    assert.match(c, /@UseGuards\(JwtAuthGuard\)/); assert.match(c, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN, Role\.STAFF\)/);
    assert.ok(!/@Public\(/.test(c), 'never public');
  });
  test('each @Get is immediately preceded by the permission decorator', () => {
    for (const m of c.matchAll(/@Get\('([^']+)'\)/g)) {
      const before = c.slice(0, m.index).trimEnd();
      assert.ok(before.endsWith("@RequirePermissions('visitor_analytics.view')"), `route ${m[1]}`);
    }
  });
  test('GET only: no write route, no write SQL', () => {
    assert.ok(!/@(Post|Put|Patch|Delete)\(/.test(c));
    const sql = code(read('./visitor-report.queries.ts'));
    assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE)\b/i.test(sql.replace(/"updatedAt"/g, '')), 'queries are SELECT-only');
  });
  test('the permission exists in the catalog and the migration and is not a default Staff permission', () => {
    assert.match(read('../../rbac/permission-catalog.ts'), /key: 'visitor_analytics\.view'/);
    const m = read('../../../../prisma/migrations/20270126010000_visitor_tracking/migration.sql');
    assert.match(m, /IN \('super-admin', 'admin'\)/);
  });
  test('the DTO whitelists the query parameters (global pipe forbids unknown ones)', () => {
    const d = read('./dto/visitor-report-query.dto.ts');
    assert.match(d, /@Max\(MAX_PAGE_SIZE\)/); assert.match(d, /@Max\(MAX_TOP_LIMIT\)/);
    assert.match(read('../../../main.ts'), /forbidNonWhitelisted: true/);
  });
  test('module wiring', () => {
    const m = read('../analytics.module.ts');
    assert.match(m, /VisitorReportController/); assert.match(m, /VisitorReportService/);
  });
});

describe('SOURCE: query strategy and data accuracy', () => {
  const q = read('./visitor-report.queries.ts');
  const svc = read('./visitor-report.service.ts');
  test('only the Phase 04 analytics_* tables feed totals; legacy page_view_events appears exactly once, in the informational count', () => {
    const legacyMentions = [...q.matchAll(/page_view_events/g)].length;
    assert.equal(legacyMentions, 1, 'exactly one SQL statement reads the legacy table');
    const fn = q.slice(q.indexOf('export async function legacyPageViewsBefore'), q.indexOf('// ----', q.indexOf('export async function legacyPageViewsBefore')));
    assert.match(fn, /page_view_events/);
    const rest = q.replace(fn, '');
    assert.ok(!/FROM "page_view_events"/.test(rest), 'no other query reads the legacy table');
  });
  test('legacy strategy is explicit in every response and never added to a total', () => {
    assert.match(svc, /included: false/); assert.match(svc, /excluded_to_prevent_double_counting/); assert.match(svc, /pageViewsBefore(Tracking)?:/);
    assert.ok(!/legacyBefore\s*\+|\+\s*out\.legacyBefore|totals.*legacy/i.test(code(svc)));
  });
  test('every query is range-bounded on an indexed time column with bound parameters', () => {
    const c = code(q);
    for (const fn of c.split('export async function ').slice(1)) {
      const name = fn.slice(0, fn.indexOf('('));
      if (['firstSessionAt'].includes(name)) continue; // MIN("startedAt"): served by the startedAt index
      assert.match(fn, /"(startedAt|viewedAt|occurredAt|createdAt)" >= \$\{|SESSIONS_IN\(w\)|EVENTS_IN\(w\)/, `${name} must be time-bounded`);
    }
    assert.ok(!/\$\{(q|req|query|dto|input)\./.test(c), 'no request value interpolated');
    assert.ok(!/\$queryRawUnsafe|\$executeRawUnsafe/.test(c + code(svc)));
    assert.equal((c.match(/Prisma\.raw\(/g) ?? []).length, 1, 'the only raw text is a whitelisted column name');
    assert.match(c, /allowed\.includes\(name\)/);
  });
  test('ranked / paged queries all carry LIMIT (no unbounded detail query)', () => {
    const c = code(q);
    for (const name of ['referrerDomains', 'campaigns', 'popularPages', 'entryExitPages', 'topProducts', 'topSearchTerms', 'topBanners']) {
      const fn = c.slice(c.indexOf(`export async function ${name}`)); const body = fn.slice(0, fn.indexOf('export async function', 10) > 0 ? fn.indexOf('export async function', 10) : undefined);
      assert.match(body, /LIMIT \$\{/, name);
    }
  });
  test('sessions and visitors are counted DISTINCT; sessions are one row per session (no join fan-out)', () => {
    assert.match(q, /COUNT\(DISTINCT "visitorId"\)/); assert.match(q, /COUNT\(DISTINCT "sessionId"\)/);
    const overview = q.slice(q.indexOf('export async function overviewTotals'), q.indexOf('export async function pageViewTotal'));
    assert.ok(!/JOIN/i.test(overview), 'overview never joins sessions to page views / events');
  });
  test('funnel maps the order_created event to the orderCreated response field', () => {
    const funnel = q.slice(q.indexOf('export async function funnelSessions'), q.indexOf('export async function topProducts'));
    assert.match(funnel, /'order_created'\)::int AS "orderCreated"/);
    assert.match(funnel, /orderCreated: 0/);
  });
  test('paid order and revenue metrics come only from stored order/payment state, never browser values', () => {
    const fn = q.slice(q.indexOf('export async function orderMetrics'), q.indexOf('export async function funnelSessions'));
    assert.match(fn, /FROM "orders"/); assert.match(fn, /JOIN "payments"/);
    assert.match(fn, /p\.status = \$\{FULL_PAYMENT_STATUS\}/); assert.match(fn, /p\.status = \$\{PARTIAL_PAYMENT_STATUS\}/); assert.match(fn, /p\.status = \$\{REFUND_PAYMENT_STATUS\}/);
    assert.match(fn, /o\."paymentStatus" = \$\{FULL_PAYMENT_STATUS\}/); assert.match(fn, /o\."paymentStatus" = \$\{PARTIAL_PAYMENT_STATUS\}/);
    assert.match(fn, /PAID_REVENUE_EXCLUDED_ORDER_STATUSES/);
    assert.doesNotMatch(fn, /analytics_events|properties|clientReportedValue/);
    assert.match(fn, /"createdAt" >= \$\{/);
    assert.match(fn, /SUM\(LEAST\(o\.total, GREATEST\(COALESCE\(pn\.net_paid, 0\), 0\)\)\)/);
  });
  test('no visitor-level or personal data is selected anywhere', () => {
    const c = code(q);
    const selects = [...c.matchAll(/SELECT[\s\S]*?FROM/g)].map((m) => m[0]).join('\n');
    for (const f of ['"userId"', '"visitorKey"', '"sessionKey"', '"title"', 'clientViewId', 'clientEventId', '"referrerUrl"', '"screenWidth"']) assert.ok(!selects.includes(f), f);
    // ids may only appear inside COUNT(DISTINCT ...)
    for (const m of selects.matchAll(/"(visitorId|sessionId)"/g)) assert.match(selects.slice(Math.max(0, m.index - 16), m.index), /DISTINCT $/, 'raw id selected');
  });
  test('reports apply a bind-safe transaction-local timeout and map timeout failures to 503', async () => {
    let query;
    await applyStatementTimeout({ $queryRaw: async (q) => { query = q; return []; } }, 10_000);
    assert.match(query.sql, /set_config\('statement_timeout'/);
    assert.deepEqual(query.values, ['10000ms']);
    await assert.rejects(() => applyStatementTimeout({ $queryRaw: async () => [] }, 0), /invalid report statement timeout/);
    assert.match(svc, /ServiceUnavailableException/); assert.match(svc, /\$transaction\(/);
  });
  test('Phase 04 tracking behaviour is untouched', () => {
    for (const f of ['visitor-tracking.core.ts', 'visitor-tracking.policy.ts', 'visitor-tracking.controller.ts', 'visitor-tracking.service.ts']) {
      const s = read(`../visitor-tracking/${f}`); assert.ok(!/visitor-report|VisitorReport/.test(s), f);
    }
  });
});
