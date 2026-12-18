// PHASE 04 - Visitor tracking: pure rules (no database, no framework) so every rule is unit-testable.
// Written rules: docs/04-visitor-tracking.md. Nothing here reads or stores an IP address, a raw user agent or a full URL.

// ------------------------------------------------------------------ limits

export const MAX_BATCH_ITEMS = 25;
export const MAX_BODY_BYTES = 32 * 1024;
export const MAX_PATH_LEN = 512;
export const MAX_TITLE_LEN = 200;
export const MAX_TEXT_LEN = 100;
export const MAX_LANGUAGE_LEN = 35;
export const MAX_TIMEZONE_LEN = 64;
/** One page can never be credited with more than 30 minutes of active time (a forgotten open tab is not engagement). */
export const MAX_PAGE_DURATION_MS = 30 * 60_000;
/** Client timestamps are untrusted: anything older than this (or in the future) is replaced by the server receive time. */
export const MAX_CLIENT_CLOCK_SKEW_MS = 10 * 60_000;

export const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// ------------------------------------------------------------------ settings

export const VISITOR_TRACKING_SETTING_KEY = 'visitor_tracking';

export interface VisitorTrackingSettings {
  /** master switch (default ON; consent gating on the storefront still applies). */
  enabled: boolean;
  /** inactivity gap after which the next hit starts a NEW session */
  sessionTimeoutMinutes: number;
}

export const DEFAULT_TRACKING_SETTINGS: VisitorTrackingSettings = { enabled: true, sessionTimeoutMinutes: 30 };
export const SESSION_TIMEOUT_LIMITS = { min: 5, max: 240 } as const;

/** Lenient read: anything missing/invalid falls back to the default, out-of-range is clamped. Never throws. */
export function normalizeTrackingSettings(raw: unknown): VisitorTrackingSettings {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_TRACKING_SETTINGS.enabled;
  const n = Number(src.sessionTimeoutMinutes);
  const minutes = Number.isFinite(n)
    ? Math.min(SESSION_TIMEOUT_LIMITS.max, Math.max(SESSION_TIMEOUT_LIMITS.min, Math.round(n)))
    : DEFAULT_TRACKING_SETTINGS.sessionTimeoutMinutes;
  return { enabled, sessionTimeoutMinutes: minutes };
}

// ------------------------------------------------------------------ sessions

export function isSessionExpired(lastActivityAt: Date, now: Date, timeoutMinutes: number): boolean {
  return now.getTime() - lastActivityAt.getTime() > timeoutMinutes * 60_000;
}

/** Client time is only a hint: accept it inside [now - skew, now], otherwise use the server receive time. */
export function clampClientTime(clientMs: unknown, now: Date): Date {
  const t = typeof clientMs === 'number' && Number.isFinite(clientMs) ? clientMs : NaN;
  const n = now.getTime();
  return Number.isNaN(t) || t > n || n - t > MAX_CLIENT_CLOCK_SKEW_MS ? now : new Date(t);
}

export function clampDuration(ms: unknown): number {
  const n = typeof ms === 'number' && Number.isFinite(ms) ? Math.round(ms) : 0;
  return Math.min(MAX_PAGE_DURATION_MS, Math.max(0, n));
}

// ------------------------------------------------------------------ text / path hygiene

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/g;

export function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  return s || null;
}

/** Pages that are never part of storefront analytics (admin, builder preview, API, framework internals). */
const EXCLUDED_PREFIXES = ['/admin', '/homepage-preview', '/api', '/_next'];
/** Routes whose remaining path segments can carry secrets (reset / recovery tokens): the path is cut after the prefix. */
const SENSITIVE_PREFIXES = ['/reset-password', '/forgot-password', '/verify-email', '/unsubscribe', '/checkout/recover', '/cart/recover'];
/** Query parameters that are safe to keep (navigation state only). Everything else is dropped, never inspected or stored. */
const SAFE_QUERY_KEYS = ['page', 'sort', 'category', 'brand', 'tab'];
const UTM_KEYS = ['source', 'medium', 'campaign', 'term', 'content'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A path segment that looks like a secret/opaque token rather than a readable slug. */
export function looksLikeToken(seg: string): boolean {
  if (UUID_RE.test(seg)) return true;
  if (seg.length < 24 || !/^[A-Za-z0-9_-]+$/.test(seg)) return false;
  const hyphens = (seg.match(/-/g) ?? []).length;
  return /\d/.test(seg) && /[A-Za-z]/.test(seg) && hyphens <= 1;
}

export interface NormalizedPage {
  /** pathname only: no query, no hash, token-like segments replaced by ":token", no trailing slash (except "/"). */
  path: string;
  /** path plus the allow-listed navigation query parameters (utm values are kept on the session, not here). */
  url: string;
}

/**
 * Accepts a path or an absolute URL and returns the storage form, or null when the page must not be tracked.
 * Never throws.
 */
export function normalizePage(raw: unknown): NormalizedPage | null {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) return null;
  let pathname: string;
  let search = '';
  try {
    const u = new URL(raw, 'http://placeholder.invalid');
    pathname = decodeURIComponent(u.pathname);
    search = u.search;
  } catch {
    return null;
  }
  pathname = pathname.replace(CONTROL_RE, '').replace(/\/{2,}/g, '/');
  if (!pathname.startsWith('/')) return null;
  const lower = pathname.toLowerCase();
  if (EXCLUDED_PREFIXES.some((p) => lower === p || lower.startsWith(`${p}/`))) return null;

  const sensitive = SENSITIVE_PREFIXES.find((p) => lower === p || lower.startsWith(`${p}/`));
  if (sensitive) pathname = pathname.slice(0, sensitive.length);
  pathname = pathname
    .split('/')
    .map((seg) => (looksLikeToken(seg) ? ':token' : seg))
    .join('/');
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');
  pathname = pathname.slice(0, MAX_PATH_LEN);

  const kept: string[] = [];
  if (!sensitive) {
    const params = new URLSearchParams(search);
    for (const k of SAFE_QUERY_KEYS) {
      const v = params.get(k);
      if (v && /^[A-Za-z0-9_.,-]{1,50}$/.test(v)) kept.push(`${k}=${v}`);
    }
  }
  return { path: pathname, url: (kept.length ? `${pathname}?${kept.join('&')}` : pathname).slice(0, 1024) };
}

// ------------------------------------------------------------------ traffic source

const SEARCH_ENGINES = /(^|\.)(google|bing|yahoo|duckduckgo|baidu|yandex|ecosia|brave|startpage|ask|naver|seznam)\./i;

export interface Utm {
  source: string | null;
  medium: string | null;
  campaign: string | null;
  term: string | null;
  content: string | null;
}
export const EMPTY_UTM: Utm = { source: null, medium: null, campaign: null, term: null, content: null };

/** Reads the five utm values (wire keys: source, medium, campaign, term, content) from a client-provided object. Lower-cased, trimmed, length-limited; anything else ignored. */
export function parseUtm(raw: unknown): Utm {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_UTM };
  const o = raw as Record<string, unknown>;
  const pick = (k: string) => {
    const value = cleanText(o[k], MAX_TEXT_LEN);
    return value && !SENSITIVE_TEXT_RE.test(value) ? value.toLowerCase() : null;
  };
  const [source, medium, campaign, term, content] = UTM_KEYS.map(pick);
  return { source, medium, campaign, term, content };
}
export const hasUtm = (u: Utm) => !!(u.source || u.medium || u.campaign);

export interface ReferrerInfo {
  /** origin + pathname only (query and hash are discarded: they can hold tokens or search terms) */
  url: string | null;
  /** lower-case hostname without a leading "www." */
  domain: string | null;
}

/** `ownHosts` = this storefront's own hostnames; a referrer from one of them is internal navigation, not a source. */
export function parseReferrer(raw: unknown, ownHosts: string[] = []): ReferrerInfo {
  const none: ReferrerInfo = { url: null, domain: null };
  if (typeof raw !== 'string' || !raw || raw.length > 2048) return none;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return none;
    const domain = u.hostname.toLowerCase().replace(/^www\./, '');
    if (!domain) return none;
    if (ownHosts.some((h) => h.toLowerCase().replace(/^www\./, '') === domain)) return none;
    return { url: `${u.origin}${u.pathname}`.slice(0, 512), domain: domain.slice(0, 255) };
  } catch {
    return none;
  }
}

export type TrafficChannel = 'direct' | 'organic' | 'referral' | 'campaign';

export function classifyChannel(utm: Utm, referrerDomain: string | null): TrafficChannel {
  if (hasUtm(utm)) return 'campaign';
  if (!referrerDomain) return 'direct';
  return SEARCH_ENGINES.test(`${referrerDomain}.`) ? 'organic' : 'referral';
}

// ------------------------------------------------------------------ device (user agent -> categories; the raw UA is never stored)

const BOT_UA = /(bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|monitor|uptime|headless|lighthouse|pingdom|curl\/|wget\/|python-requests|go-http-client|httpclient)/i;
export const isAutomatedUserAgent = (ua: string | undefined | null): boolean => !ua || BOT_UA.test(ua);

export type DeviceType = 'desktop' | 'tablet' | 'mobile';
export interface DeviceInfo { deviceType: DeviceType; browser: string; os: string }

export function classifyDevice(ua: string | undefined | null): DeviceInfo {
  const s = (ua ?? '').slice(0, 512);
  let os = 'Other';
  if (/Windows/i.test(s)) os = 'Windows';
  else if (/iPhone|iPad|iPod/i.test(s)) os = 'iOS';
  else if (/Android/i.test(s)) os = 'Android';
  else if (/CrOS/i.test(s)) os = 'ChromeOS';
  else if (/Mac OS X|Macintosh/i.test(s)) os = /Mobile/i.test(s) ? 'iOS' : 'macOS';
  else if (/Linux|X11/i.test(s)) os = 'Linux';

  let browser = 'Other';
  if (/SamsungBrowser/i.test(s)) browser = 'Samsung Internet';
  else if (/Edg(e|A|iOS)?\//i.test(s)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(s)) browser = 'Opera';
  else if (/Firefox|FxiOS/i.test(s)) browser = 'Firefox';
  else if (/Chrome|CriOS/i.test(s)) browser = 'Chrome';
  else if (/Safari/i.test(s)) browser = 'Safari';
  else if (/MSIE|Trident/i.test(s)) browser = 'Internet Explorer';

  const isTabletUa = /iPad|Tablet|PlayBook|Silk/i.test(s) || (/Android/i.test(s) && !/Mobile/i.test(s));
  // iPadOS 13+ reports a Macintosh UA and cannot be told apart from a Mac without fingerprinting-style probes: counted as desktop.
  let deviceType: DeviceType = 'desktop';
  if (isTabletUa) deviceType = 'tablet';
  else if (/Mobi|iPhone|iPod|Android.*Mobile|Windows Phone/i.test(s)) deviceType = 'mobile';
  return { deviceType, browser, os };
}

export const clampScreen = (v: unknown): number | null => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : NaN;
  return n >= 100 && n <= 10_000 ? n : null;
};

/** Country is accepted ONLY from a CDN-provided header, only when the operator opted in; it is never derived from an IP here. */
export function parseCountryHeader(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim().toUpperCase() : '';
  return /^[A-Z]{2}$/.test(s) && s !== 'XX' && s !== 'T1' ? s : null;
}

export function normalizeLanguage(v: unknown): string | null {
  const value = cleanText(v, MAX_LANGUAGE_LEN);
  return value && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/.test(value) ? value : null;
}

export function normalizeTimezone(v: unknown): string | null {
  const value = cleanText(v, MAX_TIMEZONE_LEN);
  if (!value || !/^[A-Za-z0-9_+./-]{1,64}$/.test(value)) return null;
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return value; } catch { return null; }
}

// ------------------------------------------------------------------ events

export const EVENT_TYPES = [
  'product_view',
  'product_click',
  'search',
  'category_navigation',
  'add_to_cart',
  'remove_from_cart',
  'checkout_started',
  'order_created',
  // Legacy event retained for historical dashboards/clients; it is never used as payment or revenue evidence.
  'order_completed',
  'banner_click',
  'product_compare',
  'scroll_depth',
  'outbound_click',
  'cta_click',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export const isEventType = (v: unknown): v is EventType => typeof v === 'string' && (EVENT_TYPES as readonly string[]).includes(v);

type PropKind = 'id' | 'slug' | 'text' | 'int' | 'money' | 'domain';
interface PropSpec { kind: PropKind; required?: boolean; min?: number; max?: number }

// The ONLY properties an event may carry. Anything else is dropped; there is no free-form field, so form contents,
// e-mail addresses, phone numbers, addresses and payment data have no way in.
export const EVENT_SCHEMAS: Record<EventType, Record<string, PropSpec>> = {
  product_view: { productId: { kind: 'id', required: true }, variationId: { kind: 'id' } },
  product_click: { productId: { kind: 'id', required: true }, position: { kind: 'int', min: 0, max: 1000 } },
  // Search text is deliberately not stored; length and result count preserve useful usage analytics without query contents.
  search: { termLength: { kind: 'int', required: true, min: 2, max: MAX_TEXT_LEN }, resultCount: { kind: 'int', min: 0, max: 100_000 } },
  category_navigation: { categoryId: { kind: 'id' }, categorySlug: { kind: 'slug' } },
  add_to_cart: { productId: { kind: 'id', required: true }, variationId: { kind: 'id' }, quantity: { kind: 'int', min: 1, max: 999 } },
  remove_from_cart: { productId: { kind: 'id', required: true }, variationId: { kind: 'id' }, quantity: { kind: 'int', min: 1, max: 999 } },
  checkout_started: { itemCount: { kind: 'int', min: 0, max: 999 }, value: { kind: 'money' } },
  order_created: { orderId: { kind: 'id', required: true }, itemCount: { kind: 'int', min: 0, max: 999 } },
  order_completed: { orderId: { kind: 'id', required: true }, itemCount: { kind: 'int', min: 0, max: 999 }, value: { kind: 'money' } },
  banner_click: { bannerId: { kind: 'id' }, placement: { kind: 'slug' } },
  product_compare: { productId: { kind: 'id', required: true }, comparedProductId: { kind: 'id', required: true } },
  scroll_depth: { depth: { kind: 'int', required: true, min: 25, max: 100 } },
  outbound_click: { destinationDomain: { kind: 'domain', required: true } },
  cta_click: { placement: { kind: 'slug', required: true } },
};

const PROP_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SLUG_RE = /^[A-Za-z0-9_-]{1,120}$/;
/** Free text that looks like contact or payment data is never stored. */
const SENSITIVE_TEXT_RE = /(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})|(\b(?:\d[ -]?){13,19}\b)|(\+?\d[\d\s().-]{8,}\d)/;
/** Property NAMES that must never appear (defence in depth; the allow-list already excludes them). */
export const FORBIDDEN_KEY_RE = /(pass(word)?|token|secret|card|cvv|cvc|iban|otp|pin|email|e-mail|phone|mobile|address|name|ssn|authorization|cookie)/i;

function cleanProp(spec: PropSpec, v: unknown): string | number | null {
  switch (spec.kind) {
    case 'id':
      return typeof v === 'string' && PROP_ID_RE.test(v) ? v : null;
    case 'slug':
      return typeof v === 'string' && SLUG_RE.test(v) ? v : null;
    case 'text': {
      const t = cleanText(v, MAX_TEXT_LEN);
      return t && !SENSITIVE_TEXT_RE.test(t) ? t.toLowerCase() : null;
    }
    case 'int': {
      const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : NaN;
      return n >= (spec.min ?? 0) && n <= (spec.max ?? 1_000_000) ? n : null;
    }
    case 'money': {
      const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : NaN;
      return n >= 0 && n <= 100_000_000 ? n : null;
    }
    case 'domain': {
      if (typeof v !== 'string' || v.length > 255) return null;
      try {
        const hostname = new URL(`https://${v}`).hostname.toLowerCase();
        return hostname === v.toLowerCase() && hostname.includes('.') ? hostname : null;
      } catch { return null; }
    }
  }
}

export type SanitizedEvent =
  | { ok: true; type: EventType; properties: Record<string, string | number> }
  | { ok: false; reason: string };

export function sanitizeEvent(type: unknown, props: unknown): SanitizedEvent {
  if (!isEventType(type)) return { ok: false, reason: 'unknown_event_type' };
  const schema = EVENT_SCHEMAS[type];
  const src = props && typeof props === 'object' && !Array.isArray(props) ? (props as Record<string, unknown>) : {};
  const out: Record<string, string | number> = {};
  for (const [key, spec] of Object.entries(schema)) {
    if (FORBIDDEN_KEY_RE.test(key)) continue; // never true for the shipped schemas; guards future edits
    const v = cleanProp(spec, src[key]);
    if (v !== null) out[key] = v;
    else if (spec.required) return { ok: false, reason: `invalid_${key}` };
  }
  return { ok: true, type, properties: out };
}

// ------------------------------------------------------------------ batch envelope

export type BatchItem =
  | { kind: 'page_view'; clientViewId: string; path: string; url: string; title: string | null; at: Date; referrer: string | null; utm: Utm }
  | { kind: 'page_duration'; clientViewId: string; durationMs: number }
  | { kind: 'event'; clientEventId: string; type: EventType; properties: Record<string, string | number>; path: string | null; at: Date };

export interface ParsedBatch {
  items: BatchItem[];
  /** number of items dropped for being malformed / untracked pages (reported to tests and logs, never to the visitor) */
  rejected: number;
  screenWidth: number | null;
  screenHeight: number | null;
}

/** Turns the untrusted `items` array into trusted, normalised items. Pure; never throws. */
export function parseBatchItems(rawItems: unknown, now: Date): Omit<ParsedBatch, 'screenWidth' | 'screenHeight'> {
  const items: BatchItem[] = [];
  let rejected = 0;
  if (!Array.isArray(rawItems)) return { items, rejected: 1 };
  for (const raw of rawItems.slice(0, MAX_BATCH_ITEMS)) {
    const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    if (!r) { rejected++; continue; }
    if (r.k === 'pv') {
      const page = normalizePage(r.path);
      if (!page || typeof r.id !== 'string' || !ID_RE.test(r.id)) { rejected++; continue; }
      items.push({
        kind: 'page_view', clientViewId: r.id, path: page.path, url: page.url,
        title: cleanText(r.title, MAX_TITLE_LEN), at: clampClientTime(r.at, now),
        referrer: typeof r.ref === 'string' ? r.ref : null, utm: parseUtm(r.utm),
      });
    } else if (r.k === 'pd') {
      if (typeof r.id !== 'string' || !ID_RE.test(r.id)) { rejected++; continue; }
      items.push({ kind: 'page_duration', clientViewId: r.id, durationMs: clampDuration(r.ms) });
    } else if (r.k === 'ev') {
      const ev = sanitizeEvent(r.type, r.props);
      if (!ev.ok || typeof r.id !== 'string' || !ID_RE.test(r.id)) { rejected++; continue; }
      const page = r.path === undefined || r.path === null ? null : normalizePage(r.path);
      if (typeof r.path === 'string' && !page) { rejected++; continue; } // event on an admin/excluded page
      items.push({ kind: 'event', clientEventId: r.id, type: ev.type, properties: ev.properties, path: page?.path ?? null, at: clampClientTime(r.at, now) });
    } else {
      rejected++;
    }
  }
  if (rawItems.length > MAX_BATCH_ITEMS) rejected += rawItems.length - MAX_BATCH_ITEMS;
  return { items, rejected };
}
