// PHASE 05A - pure rules of the visitor analytics REPORTING API (no database, no framework): date ranges, paging, data-status
// and response shaping. The SQL lives in visitor-report.queries.ts; the written definitions are in docs/05A-visitor-analytics-api.md.

// ------------------------------------------------------------------ reporting timezone

/**
 * Reporting timezone = Asia/Dhaka (the project's existing convention, see invoices: "Bangladesh has no DST, so +06:00 is exact").
 * Everything is STORED in UTC (analytics_* timestamps are UTC); only the day BOUNDARIES of a report are Dhaka midnights.
 */
export const REPORT_TIMEZONE = 'Asia/Dhaka';
export const REPORT_UTC_OFFSET_HOURS = 6;
export const REPORT_UTC_OFFSET_LABEL = '+06:00';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const REPORT_PRESETS = ['today', 'yesterday', 'last_7_days', 'last_30_days', 'last_90_days', 'custom'] as const;
export type ReportPreset = (typeof REPORT_PRESETS)[number];
export const MAX_RANGE_DAYS = 366;
/** analytics did not exist before Phase 04; an earlier custom date is almost certainly a typo */
export const MIN_REPORT_YEAR = 2024;

export class ReportQueryError extends Error {}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A Dhaka calendar day as UTC ms at its 00:00 (Dhaka) instant. */
function dhakaDayStart(y: number, m: number, d: number): number {
  return Date.UTC(y, m - 1, d) - REPORT_UTC_OFFSET_HOURS * HOUR;
}

function parseYmd(raw: string, field: string): { y: number; m: number; d: number } {
  const m = YMD_RE.exec(raw);
  if (!m) throw new ReportQueryError(`${field} must be a date in YYYY-MM-DD format`);
  const y = +m[1], mo = +m[2], d = +m[3];
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) throw new ReportQueryError(`${field} is not a real calendar date`);
  if (y < MIN_REPORT_YEAR) throw new ReportQueryError(`${field} is before ${MIN_REPORT_YEAR}`);
  return { y, m: mo, d };
}

const fmtYmd = (utcMsOfDhakaNoon: number) => new Date(utcMsOfDhakaNoon).toISOString().slice(0, 10);

/** today's Dhaka calendar date at "UTC midnight" so day arithmetic is plain +/- DAY */
function dhakaToday(now: Date): number {
  const shifted = new Date(now.getTime() + REPORT_UTC_OFFSET_HOURS * HOUR);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
}

export interface ReportRange {
  preset: ReportPreset;
  /** inclusive UTC instant (a Dhaka midnight) */
  from: Date;
  /** EXCLUSIVE UTC instant (the Dhaka midnight after the last included day) */
  to: Date;
  /** first / last included Dhaka calendar day, YYYY-MM-DD */
  fromDate: string;
  toDate: string;
  days: number;
  /** true when a custom `to` in the future was cut back to today */
  clamped: boolean;
  timezone: typeof REPORT_TIMEZONE;
  utcOffset: typeof REPORT_UTC_OFFSET_LABEL;
}

const PRESET_DAYS: Record<string, number> = { last_7_days: 7, last_30_days: 30, last_90_days: 90 };

/**
 * Resolves the request into one [from, to) UTC window made of whole Dhaka days. Throws ReportQueryError (-> HTTP 400) for anything
 * ambiguous or invalid. `now` is injected so tests are deterministic.
 */
export function resolveReportRange(input: { preset?: unknown; from?: unknown; to?: unknown }, now: Date): ReportRange {
  const hasFrom = input.from !== undefined && input.from !== null && input.from !== '';
  const hasTo = input.to !== undefined && input.to !== null && input.to !== '';
  let preset: ReportPreset;
  if (input.preset === undefined || input.preset === null || input.preset === '') preset = hasFrom || hasTo ? 'custom' : 'last_7_days';
  else if ((REPORT_PRESETS as readonly unknown[]).includes(input.preset)) preset = input.preset as ReportPreset;
  else throw new ReportQueryError(`preset must be one of: ${REPORT_PRESETS.join(', ')}`);

  if (preset !== 'custom' && (hasFrom || hasTo)) throw new ReportQueryError('from/to can only be used with preset=custom');

  const today = dhakaToday(now);
  let firstDay: number; // Dhaka calendar days as UTC-midnight ms
  let lastDay: number; // inclusive
  let clamped = false;

  if (preset === 'today') { firstDay = lastDay = today; }
  else if (preset === 'yesterday') { firstDay = lastDay = today - DAY; }
  else if (preset === 'custom') {
    if (!hasFrom || !hasTo) throw new ReportQueryError('preset=custom needs both from and to (YYYY-MM-DD)');
    const f = parseYmd(String(input.from), 'from');
    const t = parseYmd(String(input.to), 'to');
    firstDay = Date.UTC(f.y, f.m - 1, f.d);
    lastDay = Date.UTC(t.y, t.m - 1, t.d);
    if (firstDay > lastDay) throw new ReportQueryError('from must not be after to');
    if (firstDay > today) throw new ReportQueryError('from must not be in the future');
    if (lastDay > today) { lastDay = today; clamped = true; }
  } else {
    lastDay = today;
    firstDay = today - (PRESET_DAYS[preset] - 1) * DAY;
  }

  const days = Math.round((lastDay - firstDay) / DAY) + 1;
  if (days > MAX_RANGE_DAYS) throw new ReportQueryError(`the range may not exceed ${MAX_RANGE_DAYS} days`);
  const toIso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const fd = new Date(firstDay), ld = new Date(lastDay + DAY);
  return {
    preset,
    from: new Date(dhakaDayStart(fd.getUTCFullYear(), fd.getUTCMonth() + 1, fd.getUTCDate())),
    to: new Date(dhakaDayStart(ld.getUTCFullYear(), ld.getUTCMonth() + 1, ld.getUTCDate())),
    fromDate: toIso(firstDay),
    toDate: toIso(lastDay),
    days,
    clamped,
    timezone: REPORT_TIMEZONE,
    utcOffset: REPORT_UTC_OFFSET_LABEL,
  };
}

/** every Dhaka day of the range, for zero-filling a daily series */
export function listReportDays(range: ReportRange): string[] {
  const out: string[] = [];
  const start = Date.parse(`${range.fromDate}T00:00:00Z`);
  for (let i = 0; i < range.days; i++) out.push(fmtYmd(start + i * DAY));
  return out;
}

// ------------------------------------------------------------------ paging / limits

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_TOP_LIMIT = 10;
export const MAX_TOP_LIMIT = 50;
export const MAX_OFFSET = 10_000;

export interface PageParams { page: number; pageSize: number; offset: number }

export function resolvePage(pageRaw: unknown, pageSizeRaw: unknown): PageParams {
  const page = pageRaw === undefined || pageRaw === '' ? 1 : Number(pageRaw);
  const pageSize = pageSizeRaw === undefined || pageSizeRaw === '' ? DEFAULT_PAGE_SIZE : Number(pageSizeRaw);
  if (!Number.isInteger(page) || page < 1) throw new ReportQueryError('page must be a positive integer');
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) throw new ReportQueryError(`pageSize must be between 1 and ${MAX_PAGE_SIZE}`);
  const offset = (page - 1) * pageSize;
  if (offset > MAX_OFFSET) throw new ReportQueryError(`page is too deep (offset limit ${MAX_OFFSET}); narrow the date range instead`);
  return { page, pageSize, offset };
}

export function resolveTopLimit(raw: unknown): number {
  if (raw === undefined || raw === '') return DEFAULT_TOP_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_TOP_LIMIT) throw new ReportQueryError(`limit must be between 1 and ${MAX_TOP_LIMIT}`);
  return n;
}

export const pageMeta = (p: PageParams, total: number) => ({ page: p.page, pageSize: p.pageSize, total, totalPages: Math.max(1, Math.ceil(total / p.pageSize)) });

// ------------------------------------------------------------------ data status (missing vs zero)

export type DataStatus =
  /** tracking covered the whole range */
  | 'ok'
  /** tracking began INSIDE the range: earlier days are missing, not zero */
  | 'partial_range'
  /** tracking was running for the whole range and recorded nothing: a real zero */
  | 'no_data_in_range'
  /** the range ends before the first tracked session (or nothing was ever tracked): the numbers are UNAVAILABLE, not zero */
  | 'tracking_not_started';

export function resolveDataStatus(p: { firstSessionAt: Date | null; range: Pick<ReportRange, 'from' | 'to'>; hasRowsInRange: boolean }): DataStatus {
  if (!p.firstSessionAt || p.firstSessionAt >= p.range.to) return 'tracking_not_started';
  const startedInsideRange = p.firstSessionAt > p.range.from;
  if (!p.hasRowsInRange) return startedInsideRange ? 'partial_range' : 'no_data_in_range';
  return startedInsideRange ? 'partial_range' : 'ok';
}

export const isUnavailable = (s: DataStatus) => s === 'tracking_not_started';

// ------------------------------------------------------------------ shaping helpers

/** a rate is `null` (unknown), never 0, when its denominator is 0 */
export function ratio(part: number, whole: number, digits = 4): number | null {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return null;
  const f = 10 ** digits;
  return Math.round((part / whole) * f) / f;
}

export const round1 = (n: number | null | undefined): number | null => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);

/** DB bigint / numeric strings -> number (counts are cast to int in SQL; this guards driver differences) */
export const toNum = (v: unknown): number => {
  if (typeof v === 'bigint') return Number(v);
  const n = typeof v === 'string' ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
};

export interface DailyPoint { date: string; sessions: number; visitors: number; pageViews: number }

/** Zero-fills every Dhaka day of the range from the sparse SQL rows (days with no traffic are real zeros inside tracked time). */
export function buildDailySeries(
  range: ReportRange,
  sessionRows: { day: string; sessions: unknown; visitors: unknown }[],
  pageViewRows: { day: string; pageViews: unknown }[],
  firstSessionAt: Date | null,
): (DailyPoint | { date: string; sessions: null; visitors: null; pageViews: null })[] {
  const s = new Map(sessionRows.map((r) => [r.day, r]));
  const p = new Map(pageViewRows.map((r) => [r.day, r]));
  return listReportDays(range).map((date) => {
    // a day that ended before tracking existed is "no data", not a zero
    const dayEnd = Date.parse(`${date}T00:00:00Z`) + DAY - REPORT_UTC_OFFSET_HOURS * HOUR;
    if (!firstSessionAt || dayEnd <= firstSessionAt.getTime()) return { date, sessions: null, visitors: null, pageViews: null };
    return { date, sessions: toNum(s.get(date)?.sessions), visitors: toNum(s.get(date)?.visitors), pageViews: toNum(p.get(date)?.pageViews) };
  });
}

export const CHANNELS = ['direct', 'organic', 'referral', 'campaign'] as const;
export const DEVICE_TYPES = ['desktop', 'mobile', 'tablet'] as const;

/** Fixed categories are always present (0 when tracked-but-empty); unexpected values are kept, never dropped, so totals reconcile. */
export function fillCategories(
  rows: { key: string | null; sessions: unknown; visitors: unknown }[],
  fixed: readonly string[],
  totalSessions: number,
) {
  const map = new Map<string, { sessions: number; visitors: number }>();
  for (const k of fixed) map.set(k, { sessions: 0, visitors: 0 });
  for (const r of rows) {
    const k = r.key ?? 'unknown';
    const cur = map.get(k) ?? { sessions: 0, visitors: 0 };
    cur.sessions += toNum(r.sessions);
    cur.visitors += toNum(r.visitors);
    map.set(k, cur);
  }
  return [...map.entries()]
    .map(([key, v]) => ({ key, sessions: v.sessions, visitors: v.visitors, share: ratio(v.sessions, totalSessions) }))
    .sort((a, b) => b.sessions - a.sessions || a.key.localeCompare(b.key));
}

export const EVENT_KEYS = [
  'product_view', 'product_click', 'search', 'category_navigation', 'add_to_cart', 'remove_from_cart', 'checkout_started', 'order_created', 'order_completed', 'banner_click',
  'product_compare', 'scroll_depth', 'outbound_click', 'cta_click',
] as const;
