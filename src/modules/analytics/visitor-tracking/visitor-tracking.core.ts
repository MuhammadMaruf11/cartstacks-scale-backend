// PHASE 04 - the ingest algorithm, written against a small storage port so it runs (and is tested) without a database.
// visitor-tracking.service.ts supplies the Prisma implementation of TrackingStore; the tests supply an in-memory one.
import {
  classifyChannel,
  classifyDevice,
  clampScreen,
  EMPTY_UTM,
  hasUtm,
  ID_RE,
  isAutomatedUserAgent,
  isSessionExpired,
  normalizeLanguage,
  normalizeTimezone,
  parseBatchItems,
  parseReferrer,
  type BatchItem,
  type Utm,
  type VisitorTrackingSettings,
} from './visitor-tracking.policy';

export interface SessionRecord {
  id: string;
  sessionKey: string;
  visitorId: string;
  userId: string | null;
  startedAt: Date;
  lastActivityAt: Date;
  pageViewCount: number;
  eventCount: number;
  exitPath: string | null;
}

export interface NewSession {
  sessionKey: string;
  visitorId: string;
  userId: string | null;
  startedAt: Date;
  isNewVisitor: boolean;
  landingPath: string | null;
  referrerUrl: string | null;
  referrerDomain: string | null;
  channel: string;
  utm: Utm;
  deviceType: string;
  browser: string;
  os: string;
  screenWidth: number | null;
  screenHeight: number | null;
  language: string | null;
  timezone: string | null;
  country: string | null;
  consentBasis: string;
}

export interface PageViewRow {
  sessionId: string;
  clientViewId: string;
  sequence: number;
  path: string;
  url: string;
  title: string | null;
  referrerPath: string | null;
  viewedAt: Date;
}
export interface EventRow {
  sessionId: string;
  clientEventId: string;
  type: string;
  path: string | null;
  properties: Record<string, string | number>;
  occurredAt: Date;
}
export interface SessionPatch {
  visitorId: string;
  lastActivityAt: Date;
  endedAt?: Date;
  durationSeconds: number;
  pageViewCount: number;
  eventCount: number;
  exitPath: string | null;
  userId?: string;
}

export interface TrackingStore {
  /** finds or creates the visitor; `sessionCount` is the number of sessions it had BEFORE this call (0 = brand new). */
  upsertVisitor(visitorKey: string, now: Date): Promise<{ id: string; sessionCount: number }>;
  findSession(sessionKey: string): Promise<SessionRecord | null>;
  /** creates the session and increments the visitor's sessionCount / lastSeenAt */
  createSession(data: NewSession): Promise<SessionRecord>;
  existingViewIds(sessionId: string, clientViewIds: string[]): Promise<Set<string>>;
  insertPageViews(rows: PageViewRow[]): Promise<void>;
  getViews(sessionId: string, clientViewIds: string[]): Promise<{ clientViewId: string; durationMs: number; viewedAt: Date }[]>;
  setViewDurations(sessionId: string, updates: { clientViewId: string; durationMs: number }[]): Promise<void>;
  /** inserts, ignoring duplicates of (sessionId, clientEventId); returns the number actually inserted */
  insertEvents(rows: EventRow[]): Promise<number>;
  updateSession(id: string, patch: SessionPatch): Promise<void>;
  /** keeps the existing dashboard (PageViewEvent) fed; receives ONLY newly inserted page views */
  insertLegacyPageViews(rows: { path: string; sessionId: string; referrer: string | null; createdAt: Date }[]): Promise<void>;
}

export interface IngestRequest {
  visitorKey: unknown;
  sessionKey: unknown;
  /** 'granted' (visitor accepted) | 'not_required' (site has no consent gate). Anything else is refused. */
  consent: unknown;
  items: unknown;
  screenWidth?: unknown;
  screenHeight?: unknown;
  language?: unknown;
  timezone?: unknown;
  userId?: string | null;
  userAgent?: string;
  /** hostnames of this storefront, so same-site referrers are not counted as a traffic source */
  ownHosts?: string[];
  country?: string | null;
}

export interface IngestResult {
  success: true;
  /** false when nothing was stored for a policy reason (disabled / no consent / automated / invalid) */
  accepted: boolean;
  reason?: 'disabled' | 'no_consent' | 'automated' | 'invalid_ids' | 'empty';
  /** the key the client must use from now on (differs from the one it sent when the old session timed out) */
  sessionKey?: string;
  pageViews: number;
  events: number;
  durations: number;
  rejected: number;
  /** Per-item acknowledgement for the client queue; invalid items are deliberately omitted. */
  acknowledged: Array<{ k: 'pv' | 'pd' | 'ev'; id: string }>;
}

const blank = (accepted: boolean, reason: IngestResult['reason'], extra: Partial<IngestResult> = {}): IngestResult => ({
  success: true, accepted, reason, pageViews: 0, events: 0, durations: 0, rejected: 0, acknowledged: [], ...extra,
});

export async function ingestBatch(
  store: TrackingStore,
  req: IngestRequest,
  settings: VisitorTrackingSettings,
  deps: { now: Date; newSessionKey: () => string },
): Promise<IngestResult> {
  const { now } = deps;
  if (!settings.enabled) return blank(false, 'disabled');
  if (req.consent !== 'granted' && req.consent !== 'not_required') return blank(false, 'no_consent');
  if (isAutomatedUserAgent(req.userAgent)) return blank(false, 'automated');
  if (typeof req.visitorKey !== 'string' || !ID_RE.test(req.visitorKey) || typeof req.sessionKey !== 'string' || !ID_RE.test(req.sessionKey)) {
    return blank(false, 'invalid_ids');
  }
  const { items, rejected } = parseBatchItems(req.items, now);
  if (!items.length) return blank(false, 'empty', { rejected });

  const durations = items.filter((i): i is Extract<BatchItem, { kind: 'page_duration' }> => i.kind === 'page_duration');
  const views = items.filter((i): i is Extract<BatchItem, { kind: 'page_view' }> => i.kind === 'page_view');
  const events = items.filter((i): i is Extract<BatchItem, { kind: 'event' }> => i.kind === 'event');
  const creates = views.length + events.length > 0;

  // ---- resolve the session (reuse / time out / create)
  let sessionKey = req.sessionKey;
  let session = await store.findSession(sessionKey);
  // A session key is untrusted input. Bind it to the submitted visitor identity before accepting any page/event data.
  // Otherwise a caller who learns another session key could append events to that visitor's session.
  const visitor = session ? await store.upsertVisitor(req.visitorKey, now) : null;
  if (session && visitor && session.visitorId !== visitor.id) return blank(false, 'invalid_ids');
  if (session && isSessionExpired(session.lastActivityAt, now, settings.sessionTimeoutMinutes)) {
    // Inactivity timeout: close the prior session at the inferred timeout boundary. Any new view/event starts another session; durations still belong to the old one.
    const old = session;
    let latest = old.lastActivityAt;
    if (durations.length) {
      const r = await applyDurations(store, old, durations, now);
      if (r.latest > latest) latest = r.latest;
    }
    const timeoutMs = settings.sessionTimeoutMinutes * 60_000;
    const endedAt = new Date(Math.min(now.getTime(), latest.getTime() + timeoutMs));
    await store.updateSession(old.id, {
      visitorId: old.visitorId,
      lastActivityAt: latest,
      endedAt,
      durationSeconds: Math.max(0, Math.floor((latest.getTime() - old.startedAt.getTime()) / 1000)),
      pageViewCount: old.pageViewCount,
      eventCount: old.eventCount,
      exitPath: old.exitPath,
    });
    session = null;
    if (creates) sessionKey = deps.newSessionKey();
  }
  if (!session) {
    if (!creates) return blank(true, undefined, { rejected, acknowledged: items.map(acknowledgeItem) }); // stale/unknown durations are acknowledged so the bounded client queue can drain
    const resolvedVisitor = visitor ?? await store.upsertVisitor(req.visitorKey, now);
    const first = views[0];
    const referrer = first ? parseReferrer(first.referrer, req.ownHosts) : { url: null, domain: null };
    const utm = first && hasUtm(first.utm) ? first.utm : EMPTY_UTM;
    const device = classifyDevice(req.userAgent);
    session = await store.createSession({
      sessionKey,
      visitorId: resolvedVisitor.id,
      userId: req.userId ?? null,
      startedAt: [...views.map((v) => v.at), ...events.map((e) => e.at)].reduce((a, b) => (a < b ? a : b), now),
      isNewVisitor: resolvedVisitor.sessionCount === 0,
      landingPath: first?.path ?? events[0]?.path ?? null,
      referrerUrl: referrer.url,
      referrerDomain: referrer.domain,
      channel: classifyChannel(utm, referrer.domain),
      utm,
      ...device,
      screenWidth: clampScreen(req.screenWidth),
      screenHeight: clampScreen(req.screenHeight),
      language: normalizeLanguage(req.language),
      timezone: normalizeTimezone(req.timezone),
      country: req.country ?? null,
      consentBasis: String(req.consent),
    });
  }

  // ---- page views (duplicates of an already stored clientViewId are skipped: refresh / retry / strict mode)
  let pageViews = 0;
  let pageViewCount = session.pageViewCount;
  let exitPath = session.exitPath;
  let activity = session.lastActivityAt;
  if (views.length) {
    const seen = await store.existingViewIds(session.id, views.map((v) => v.clientViewId));
    const fresh: Extract<BatchItem, { kind: 'page_view' }>[] = [];
    const rows: PageViewRow[] = [];
    const taken = new Set<string>();
    for (const v of views) {
      if (seen.has(v.clientViewId) || taken.has(v.clientViewId)) continue;
      taken.add(v.clientViewId);
      pageViewCount += 1;
      rows.push({
        sessionId: session.id, clientViewId: v.clientViewId, sequence: pageViewCount, path: v.path, url: v.url,
        title: v.title, referrerPath: exitPath, viewedAt: v.at,
      });
      exitPath = v.path;
      if (v.at > activity) activity = v.at;
      fresh.push(v);
    }
    if (rows.length) {
      await store.insertPageViews(rows);
      pageViews = rows.length;
      await store.insertLegacyPageViews(
        rows.map((r, i) => ({
          path: r.path,
          sessionId: sessionKey,
          // only the landing view carries the external referrer (origin + path, no query); later views have none
          referrer: r.sequence === 1 ? parseReferrer(fresh[i].referrer, req.ownHosts).url : null,
          createdAt: r.viewedAt,
        })),
      );
    }
  }

  // ---- durations
  let durationCount = 0;
  if (durations.length) {
    const r = await applyDurations(store, session, durations, now);
    durationCount = r.applied;
    if (r.latest > activity) activity = r.latest;
  }

  // ---- events
  let eventCount = session.eventCount;
  let inserted = 0;
  if (events.length) {
    inserted = await store.insertEvents(
      events.map((e) => ({ sessionId: session!.id, clientEventId: e.clientEventId, type: e.type, path: e.path, properties: e.properties, occurredAt: e.at })),
    );
    eventCount += inserted;
    for (const e of events) if (e.at > activity) activity = e.at;
  }

  await store.updateSession(session.id, {
    visitorId: session.visitorId,
    lastActivityAt: activity,
    durationSeconds: Math.max(0, Math.floor((activity.getTime() - session.startedAt.getTime()) / 1000)),
    pageViewCount,
    eventCount,
    exitPath,
    ...(req.userId && !session.userId ? { userId: req.userId } : {}),
  });

  return {
    success: true, accepted: true, sessionKey, pageViews, events: inserted, durations: durationCount, rejected,
    acknowledged: items.map(acknowledgeItem),
  };
}

function acknowledgeItem(item: BatchItem) {
  return {
    k: item.kind === 'page_view' ? 'pv' as const : item.kind === 'page_duration' ? 'pd' as const : 'ev' as const,
    id: item.kind === 'event' ? item.clientEventId : item.clientViewId,
  };
}

/** A view's stored duration only ever grows (late / reordered beacons cannot shrink it). Returns the latest implied activity time. */
async function applyDurations(
  store: TrackingStore,
  session: SessionRecord,
  durations: Extract<BatchItem, { kind: 'page_duration' }>[],
  now: Date,
): Promise<{ applied: number; latest: Date }> {
  const best = new Map<string, number>();
  for (const d of durations) best.set(d.clientViewId, Math.max(best.get(d.clientViewId) ?? 0, d.durationMs));
  const rows = await store.getViews(session.id, [...best.keys()]);
  const updates: { clientViewId: string; durationMs: number }[] = [];
  let latest = session.lastActivityAt;
  for (const r of rows) {
    const next = best.get(r.clientViewId) ?? 0;
    if (next > r.durationMs) {
      updates.push({ clientViewId: r.clientViewId, durationMs: next });
      const end = new Date(Math.min(now.getTime(), r.viewedAt.getTime() + next));
      if (end > latest) latest = end;
    }
  }
  if (updates.length) await store.setViewDurations(session.id, updates);
  return { applied: updates.length, latest };
}
