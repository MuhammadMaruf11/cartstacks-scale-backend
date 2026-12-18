import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { VisitorTrackingService } from '../visitor-tracking/visitor-tracking.service';
import type { VisitorReportQueryDto } from './dto/visitor-report-query.dto';
import * as Q from './visitor-report.queries';
import { shapeCountries, shapeEventTotals, shapeFunnel, shapeOrders, shapeOverview, shapePopularPage } from './visitor-report.shape';
import {
  CHANNELS, DEVICE_TYPES, ReportQueryError, buildDailySeries, fillCategories, isUnavailable, pageMeta, ratio, resolveDataStatus,
  resolvePage, resolveReportRange, resolveTopLimit, round1, toNum, type DataStatus, type ReportRange,
} from './visitor-report.policy';

const STATEMENT_TIMEOUT_MS = 10_000;

// PHASE 05A - read-only reporting over analytics_* (Phase 04). Definitions, timezone and the legacy strategy:
// docs/05A-visitor-analytics-api.md. Each report runs in ONE short read transaction with a 10 s statement timeout, so an expensive
// range can never hold the database: it answers 503 "narrow the range" instead.
@Injectable()
export class VisitorReportService {
  private readonly logger = new Logger(VisitorReportService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly tracking: VisitorTrackingService,
  ) {}

  overview(q: VisitorReportQueryDto, now = new Date()) {
    return this.report(q, now, async (db, range, ctx) => {
      const totals = await Q.overviewTotals(db, range);
      const pageViews = await Q.pageViewTotal(db, range);
      const sRows = await Q.dailySessions(db, range);
      const pRows = await Q.dailyPageViews(db, range);
      const hasRows = totals.sessions > 0 || pageViews > 0;
      const status = resolveDataStatus({ firstSessionAt: ctx.first, range, hasRowsInRange: hasRows });
      return {
        status,
        data: {
          totals: shapeOverview(totals, pageViews, status),
          daily: buildDailySeries(range, sRows, pRows, ctx.first),
        },
      };
    });
  }

  trafficSources(q: VisitorReportQueryDto, now = new Date()) {
    const page = this.page(q);
    const top = this.top(q);
    return this.report(q, now, async (db, range, ctx) => {
      const channels = await Q.sessionsBy(db, range, 'channel');
      const total = channels.reduce((n, r) => n + toNum(r.sessions), 0);
      const status = resolveDataStatus({ firstSessionAt: ctx.first, range, hasRowsInRange: total > 0 });
      if (isUnavailable(status)) return { status, data: { totalSessions: null, channels: [], referrerDomains: { items: [], ...pageMeta(page, 0) }, campaigns: [] } };
      const domains = await Q.referrerDomains(db, range, page.pageSize, page.offset);
      const camps = await Q.campaigns(db, range, top);
      return {
        status,
        data: {
          totalSessions: total,
          channels: fillCategories(channels, CHANNELS, total),
          referrerDomains: {
            items: domains.rows.map((r) => ({ domain: r.domain, sessions: toNum(r.sessions), visitors: toNum(r.visitors), share: ratio(toNum(r.sessions), total) })),
            ...pageMeta(page, domains.total),
          },
          campaigns: camps.map((r) => ({ source: r.source, medium: r.medium, campaign: r.campaign, sessions: toNum(r.sessions), visitors: toNum(r.visitors) })),
        },
      };
    });
  }

  audience(q: VisitorReportQueryDto, now = new Date()) {
    const top = this.top(q);
    return this.report(q, now, async (db, range, ctx) => {
      const devices = await Q.sessionsBy(db, range, 'deviceType');
      const total = devices.reduce((n, r) => n + toNum(r.sessions), 0);
      const status = resolveDataStatus({ firstSessionAt: ctx.first, range, hasRowsInRange: total > 0 });
      if (isUnavailable(status)) return { status, data: { totalSessions: null, devices: [], browsers: [], operatingSystems: [], countries: { available: false, items: [], unknownSessions: null } } };
      const browsers = await Q.sessionsBy(db, range, 'browser');
      const oses = await Q.sessionsBy(db, range, 'os');
      const countries = await Q.sessionsBy(db, range, 'country', { nonNull: true }); // at most ~250 rows
      return {
        status,
        data: {
          totalSessions: total,
          devices: fillCategories(devices, DEVICE_TYPES, total),
          browsers: fillCategories(browsers, [], total),
          operatingSystems: fillCategories(oses, [], total),
          // `country` exists only when a CDN header is trusted (VISITOR_TRACKING_TRUST_COUNTRY_HEADER): otherwise available:false, not "0".
          countries: shapeCountries(countries, total, top),
        },
      };
    });
  }

  pages(q: VisitorReportQueryDto, kind: 'popular' | 'landing' | 'exit', now = new Date()) {
    const page = this.page(q);
    return this.report(q, now, async (db, range, ctx) => {
      if (kind === 'popular') {
        const r = await Q.popularPages(db, range, page.pageSize, page.offset);
        const status = resolveDataStatus({ firstSessionAt: ctx.first, range, hasRowsInRange: r.total > 0 });
        if (isUnavailable(status)) return { status, data: { items: [], ...pageMeta(page, 0) } };
        return {
          status,
          data: {
            items: r.rows.map(shapePopularPage),
            ...pageMeta(page, r.total),
          },
        };
      }
      const r = await Q.entryExitPages(db, range, kind === 'landing' ? 'landingPath' : 'exitPath', page.pageSize, page.offset);
      const status = resolveDataStatus({ firstSessionAt: ctx.first, range, hasRowsInRange: r.total > 0 });
      if (isUnavailable(status)) return { status, data: { items: [], ...pageMeta(page, 0) } };
      return {
        status,
        data: {
          items: r.rows.map((p) => ({ path: p.path, sessions: toNum(p.sessions), visitors: toNum(p.visitors), avgSessionDurationSeconds: round1(p.avgDuration) })),
          ...pageMeta(page, r.total),
        },
      };
    });
  }

  events(q: VisitorReportQueryDto, now = new Date()) {
    const top = this.top(q);
    return this.report(q, now, async (db, range, ctx) => {
      const rows = await Q.eventTotals(db, range);
      const sessionsRows = await Q.sessionsBy(db, range, 'channel'); // tracked-session presence for the data status
      const sessionTotal = sessionsRows.reduce((n, r) => n + toNum(r.sessions), 0);
      const status = resolveDataStatus({ firstSessionAt: ctx.first, range, hasRowsInRange: sessionTotal > 0 });
      if (isUnavailable(status)) return { status, data: { totals: [], orders: null, funnel: null, topViewedProducts: [], topClickedProducts: [], searchTerms: [], banners: [] } };
      const orders = await Q.orderMetrics(db, range);
      const funnel = await Q.funnelSessions(db, range);
      const viewed = await Q.topProducts(db, range, 'product_view', top);
      const clicked = await Q.topProducts(db, range, 'product_click', top);
      const terms = await Q.topSearchTerms(db, range, top);
      const banners = await Q.topBanners(db, range, top);
      const names = await this.productNames([...viewed, ...clicked].map((p) => p.productId));
      const prod = (p: { productId: string; events: number; sessions: number }) => ({
        productId: p.productId, name: names.get(p.productId)?.name ?? null, slug: names.get(p.productId)?.slug ?? null, events: toNum(p.events), sessions: toNum(p.sessions),
      });
      return {
        status,
        data: {
          totals: shapeEventTotals(rows),
          orders: shapeOrders(orders),
          funnel: shapeFunnel(funnel),
          topViewedProducts: viewed.map(prod),
          topClickedProducts: clicked.map(prod),
          searchTerms: terms.map((t) => ({
            term: t.term, searches: toNum(t.searches), sessions: toNum(t.sessions),
            noResultSearches: toNum(t.noResults), avgResults: toNum(t.withResults) > 0 ? round1(t.avgResults) : null,
          })),
          banners: banners.map((b) => ({ placement: b.placement, bannerId: b.bannerId, clicks: toNum(b.clicks), sessions: toNum(b.sessions) })),
        },
      };
    });
  }

  // ------------------------------------------------------------------ plumbing

  private page(q: VisitorReportQueryDto) {
    try { return resolvePage(q.page, q.pageSize); } catch (e) { throw this.bad(e); }
  }
  private top(q: VisitorReportQueryDto) {
    try { return resolveTopLimit(q.limit); } catch (e) { throw this.bad(e); }
  }
  private bad(e: unknown) {
    return e instanceof ReportQueryError ? new BadRequestException(e.message) : e;
  }

  private async productNames(ids: string[]) {
    const unique = [...new Set(ids)].filter((i) => /^[A-Za-z0-9_.:-]{1,64}$/.test(i));
    if (!unique.length) return new Map<string, { name: string; slug: string }>();
    const rows = await this.prisma.product.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, slug: true } });
    return new Map(rows.map((r) => [r.id, { name: r.name, slug: r.slug }]));
  }

  private async report<T extends { status: DataStatus; data: unknown }>(
    q: VisitorReportQueryDto,
    now: Date,
    run: (db: Q.Db, range: ReportRange, ctx: { first: Date | null }) => Promise<T>,
  ) {
    let range: ReportRange;
    try { range = resolveReportRange(q, now); } catch (e) { throw this.bad(e); }
    try {
      const out = await this.prisma.$transaction(
        async (tx) => {
          await Q.applyStatementTimeout(tx, STATEMENT_TIMEOUT_MS);
          const first = await Q.firstSessionAt(tx);
          const result = await run(tx, range, { first });
          // legacy page views before tracking began: informational, never part of any total above
          const legacyBefore = await Q.legacyPageViewsBefore(tx, range, first);
          return { result, first, legacyBefore };
        },
        { timeout: 20_000, maxWait: 5_000 },
      );
      const settings = await this.tracking.getSettings();
      return {
        success: true,
        range: {
          preset: range.preset, from: range.from.toISOString(), to: range.to.toISOString(), fromDate: range.fromDate, toDate: range.toDate,
          days: range.days, clamped: range.clamped, timezone: range.timezone, utcOffset: range.utcOffset,
        },
        status: out.result.status,
        data: out.result.data,
        meta: {
          source: 'analytics_* (Phase 04 first-party tracking)',
          trackingEnabled: settings.enabled,
          trackingStartedAt: out.first ? out.first.toISOString() : null,
          legacy: {
            // PageViewEvent is written by the SAME hits as analytics_page_views, so adding it would double count: it is excluded.
            included: false,
            strategy: 'excluded_to_prevent_double_counting',
            pageViewsBeforeTracking: out.legacyBefore,
          },
          generatedAt: now.toISOString(),
        },
      };
    } catch (err) {
      const msg = String((err as { message?: string })?.message ?? '');
      if (/statement timeout|57014|canceling statement/i.test(msg)) {
        throw new ServiceUnavailableException('This report took too long. Choose a shorter date range and try again.');
      }
      const detail = err instanceof Prisma.PrismaClientKnownRequestError ? err.code : err instanceof Error ? err.name : 'unknown_error';
      this.logger.error(`visitor report failed (${detail})`);
      throw err;
    }
  }
}
