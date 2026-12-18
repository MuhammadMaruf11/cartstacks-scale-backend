import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  ingestBatch,
  type EventRow,
  type IngestRequest,
  type IngestResult,
  type NewSession,
  type PageViewRow,
  type SessionPatch,
  type SessionRecord,
  type TrackingStore,
} from './visitor-tracking.core';
import { normalizeTrackingSettings, VISITOR_TRACKING_SETTING_KEY, type VisitorTrackingSettings } from './visitor-tracking.policy';

const SETTINGS_CACHE_MS = 30_000;

const SESSION_SELECT = {
  id: true, sessionKey: true, visitorId: true, userId: true, startedAt: true, lastActivityAt: true,
  pageViewCount: true, eventCount: true, exitPath: true,
} satisfies Prisma.AnalyticsSessionSelect;

// PHASE 04. Thin Prisma adapter around ingestBatch() (visitor-tracking.core.ts holds every decision). Rules and privacy notes:
// docs/04-visitor-tracking.md. Writes are a handful of small indexed statements per batch (one batch per page view, not per event).
@Injectable()
export class VisitorTrackingService {
  private readonly logger = new Logger(VisitorTrackingService.name);
  private cached: { at: number; value: VisitorTrackingSettings } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /** Env kill switch (VISITOR_TRACKING_DISABLED=true) beats the stored setting; the setting is cached for 30 s. */
  async getSettings(now = Date.now()): Promise<VisitorTrackingSettings> {
    if (/^(1|true|yes)$/i.test(process.env.VISITOR_TRACKING_DISABLED ?? '')) {
      return { ...normalizeTrackingSettings(null), enabled: false };
    }
    if (this.cached && now - this.cached.at < SETTINGS_CACHE_MS) return this.cached.value;
    let value: VisitorTrackingSettings;
    try {
      const row = await this.prisma.siteSetting.findUnique({ where: { key: VISITOR_TRACKING_SETTING_KEY } });
      value = normalizeTrackingSettings(row?.value);
    } catch (err) {
      const detail = err instanceof Prisma.PrismaClientKnownRequestError ? err.code : err instanceof Error ? err.name : 'unknown_error';
      this.logger.warn(`visitor_tracking setting unreadable (${detail}); using defaults`);
      value = normalizeTrackingSettings(null);
    }
    this.cached = { at: now, value };
    return value;
  }

  async collect(req: IngestRequest, now: Date = new Date()): Promise<IngestResult> {
    const settings = await this.getSettings(now.getTime());
    return ingestBatch(this.store(), req, settings, { now, newSessionKey: () => randomUUID().replace(/-/g, '') });
  }

  private store(): TrackingStore {
    const db = this.prisma;
    return {
      async upsertVisitor(visitorKey, now) {
        const existing = await db.analyticsVisitor.findUnique({ where: { visitorKey }, select: { id: true, sessionCount: true } });
        if (existing) return existing;
        try {
          const created = await db.analyticsVisitor.create({ data: { visitorKey, firstSeenAt: now, lastSeenAt: now }, select: { id: true, sessionCount: true } });
          return created;
        } catch (err) {
          // two first requests of one new visitor raced on the unique key: read the winner
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            const winner = await db.analyticsVisitor.findUniqueOrThrow({ where: { visitorKey }, select: { id: true, sessionCount: true } });
            return winner;
          }
          throw err;
        }
      },
      async findSession(sessionKey) {
        return db.analyticsSession.findUnique({ where: { sessionKey }, select: SESSION_SELECT });
      },
      async createSession(d: NewSession): Promise<SessionRecord> {
        try {
          const [session] = await db.$transaction([
            db.analyticsSession.create({
              data: {
                sessionKey: d.sessionKey, visitorId: d.visitorId, userId: d.userId, startedAt: d.startedAt, lastActivityAt: d.startedAt,
                isNewVisitor: d.isNewVisitor, landingPath: d.landingPath, exitPath: null, referrerUrl: d.referrerUrl, referrerDomain: d.referrerDomain,
                channel: d.channel, utmSource: d.utm.source, utmMedium: d.utm.medium, utmCampaign: d.utm.campaign, utmTerm: d.utm.term,
                utmContent: d.utm.content, deviceType: d.deviceType, browser: d.browser, os: d.os, screenWidth: d.screenWidth,
                screenHeight: d.screenHeight, language: d.language, timezone: d.timezone, country: d.country, consentBasis: d.consentBasis,
              },
              select: SESSION_SELECT,
            }),
            db.analyticsVisitor.update({ where: { id: d.visitorId }, data: { sessionCount: { increment: 1 }, lastSeenAt: d.startedAt } }),
          ]);
          return session;
        } catch (err) {
          // a concurrent first batch of the same session created it already: use that one
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            const winner = await db.analyticsSession.findUniqueOrThrow({ where: { sessionKey: d.sessionKey }, select: SESSION_SELECT });
            if (winner.visitorId !== d.visitorId) throw new Error('visitor_session_conflict');
            return winner;
          }
          throw err;
        }
      },
      async existingViewIds(sessionId, ids) {
        const rows = await db.analyticsPageView.findMany({ where: { sessionId, clientViewId: { in: ids } }, select: { clientViewId: true } });
        return new Set(rows.map((r) => r.clientViewId));
      },
      async insertPageViews(rows: PageViewRow[]) {
        // UNIQUE(sessionId, clientViewId) + skipDuplicates: a concurrent duplicate inserts nothing
        await db.analyticsPageView.createMany({ data: rows, skipDuplicates: true });
      },
      async getViews(sessionId, ids) {
        return db.analyticsPageView.findMany({ where: { sessionId, clientViewId: { in: ids } }, select: { clientViewId: true, durationMs: true, viewedAt: true } });
      },
      async setViewDurations(sessionId, updates) {
        // `durationMs < new` keeps the value monotonic even if two beacons race
        await db.$transaction(
          updates.map((u) => db.analyticsPageView.updateMany({ where: { sessionId, clientViewId: u.clientViewId, durationMs: { lt: u.durationMs } }, data: { durationMs: u.durationMs } })),
        );
      },
      async insertEvents(rows: EventRow[]) {
        const res = await db.analyticsEvent.createMany({
          data: rows.map((r) => ({ ...r, properties: r.properties as Prisma.InputJsonValue })),
          skipDuplicates: true,
        });
        return res.count;
      },
      async updateSession(id, p: SessionPatch) {
        await db.$transaction([
          db.analyticsSession.update({
            where: { id },
            data: {
              lastActivityAt: p.lastActivityAt, durationSeconds: p.durationSeconds, pageViewCount: p.pageViewCount,
              eventCount: p.eventCount, exitPath: p.exitPath, ...(p.endedAt ? { endedAt: p.endedAt } : {}), ...(p.userId ? { userId: p.userId } : {}),
            },
          }),
          db.analyticsVisitor.updateMany({ where: { id: p.visitorId, lastSeenAt: { lt: p.lastActivityAt } }, data: { lastSeenAt: p.lastActivityAt } }),
        ]);
      },
      async insertLegacyPageViews(rows) {
        // Keeps the existing admin dashboard (PageViewEvent) fed. No user agent is stored any more; the referrer is origin + path only.
        await db.pageViewEvent.createMany({ data: rows.map((r) => ({ path: r.path, sessionId: r.sessionId, referrer: r.referrer, userAgent: null, createdAt: r.createdAt })) });
      },
    };
  }
}
