import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { cleanText, normalizePage, parseReferrer, sanitizeEvent } from '../visitor-tracking/visitor-tracking.policy';
import type { VisitorBulkDeleteDto, VisitorBulkDeletePreviewDto, VisitorDeleteDto, VisitorManagementQueryDto } from './dto/visitor-management-query.dto';
import { ReportQueryError, resolvePage, resolveReportRange } from './visitor-report.policy';
import { bulkVisitorDeleteConfirmation, canonicalVisitorIds } from './visitor-management.policy';
import { redactAuditData } from '../../rbac/audit-redact.util';

const PRODUCT_EVENTS = ['product_view', 'product_click', 'product_compare', 'add_to_cart', 'remove_from_cart'];

@Injectable()
export class VisitorManagementService {
  constructor(private readonly prisma: PrismaService) {}

  private filters(q: VisitorManagementQueryDto, from: Date, to: Date): Prisma.AnalyticsSessionWhereInput {
    return {
      startedAt: { gte: from, lt: to },
      ...(q.campaign ? { utmCampaign: { contains: q.campaign.slice(0, 100), mode: 'insensitive' } } : {}),
      ...(q.source ? { utmSource: { contains: q.source.slice(0, 100), mode: 'insensitive' } } : {}),
      ...(q.medium ? { utmMedium: { contains: q.medium.slice(0, 100), mode: 'insensitive' } } : {}),
    };
  }

  private attributionFilters(q: VisitorManagementQueryDto): Prisma.AnalyticsSessionWhereInput {
    return {
      ...(q.campaign ? { utmCampaign: { contains: q.campaign.slice(0, 100), mode: 'insensitive' } } : {}),
      ...(q.source ? { utmSource: { contains: q.source.slice(0, 100), mode: 'insensitive' } } : {}),
      ...(q.medium ? { utmMedium: { contains: q.medium.slice(0, 100), mode: 'insensitive' } } : {}),
    };
  }

  private order(sort: VisitorManagementQueryDto['sort']) {
    if (sort === 'oldest') return [{ startedAt: 'asc' as const }, { id: 'asc' as const }];
    return [{ startedAt: 'desc' as const }, { id: 'desc' as const }];
  }

  private async visitorCounts(visitorId: string) {
    const [sessions, pageViews, events] = await Promise.all([
      this.prisma.analyticsSession.count({ where: { visitorId } }),
      this.prisma.analyticsPageView.count({ where: { session: { is: { visitorId } } } }),
      this.prisma.analyticsEvent.count({ where: { session: { is: { visitorId } } } }),
    ]);
    return { visitors: 1, sessions, pageViews, events };
  }

  private deleteConfirmation(visitorId: string, counts: { visitors: number; sessions: number; pageViews: number; events: number }) {
    return createHash('sha256').update(JSON.stringify({ visitorId, counts, operation: 'visitor-delete-v1' })).digest('hex');
  }

  private async selectedVisitorCounts(db: any, visitorIds: string[]) {
    const where = { visitorId: { in: visitorIds } };
    const [visitors, sessions, pageViews, events] = await Promise.all([
      db.analyticsVisitor.count({ where: { id: { in: visitorIds } } }),
      db.analyticsSession.count({ where }),
      db.analyticsPageView.count({ where: { session: { is: where } } }),
      db.analyticsEvent.count({ where: { session: { is: where } } }),
    ]);
    return { visitors, sessions, pageViews, events };
  }

  private bulkDeleteConfirmation(visitorIds: string[], counts: { visitors: number; sessions: number; pageViews: number; events: number }) {
    return bulkVisitorDeleteConfirmation(visitorIds, counts);
  }

  async previewBulkDelete(dto: VisitorBulkDeletePreviewDto) {
    let visitorIds: string[];
    try { visitorIds = canonicalVisitorIds(dto.visitorIds); }
    catch { throw new BadRequestException('Select between 1 and 50 unique visitors.'); }
    const counts = await this.selectedVisitorCounts(this.prisma, visitorIds);
    if (counts.visitors !== visitorIds.length) throw new NotFoundException('One or more selected visitors no longer exist. Refresh the list and preview again.');
    return { success: true, counts, selectedVisitors: visitorIds.length, confirmationToken: this.bulkDeleteConfirmation(visitorIds, counts), cascade: ['sessions', 'page_views', 'events'] };
  }

  async deleteSelectedVisitors(dto: VisitorBulkDeleteDto, actorId: string) {
    let visitorIds: string[];
    try { visitorIds = canonicalVisitorIds(dto.visitorIds); }
    catch { throw new BadRequestException('Select between 1 and 50 unique visitors.'); }
    if (!actorId || dto.expectedVisitors !== visitorIds.length) {
      throw new BadRequestException('Selected visitor confirmation is invalid. Preview the selection again.');
    }
    const expected = { visitors: dto.expectedVisitors, sessions: dto.expectedSessions, pageViews: dto.expectedPageViews, events: dto.expectedEvents };
    const confirmation = this.bulkDeleteConfirmation(visitorIds, expected);
    if (dto.confirmation !== confirmation) throw new ConflictException('Bulk deletion confirmation is invalid. Preview the selection again.');
    const entityId = `visitor-bulk-delete:${confirmation}`;
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('visitor-analytics-management-delete'))`;
      const prior = await tx.auditLog.findFirst({ where: { action: 'visitor_analytics.visitor_bulk_delete', module: 'visitor_analytics', entityId } });
      if (prior) return { success: true, deleted: prior.after, alreadyApplied: true };
      const counts = await this.selectedVisitorCounts(tx, visitorIds);
      if (JSON.stringify(counts) !== JSON.stringify(expected)) throw new ConflictException('Visitor data changed after preview. Refresh the selection and preview again.');
      const deleted = await tx.analyticsVisitor.deleteMany({ where: { id: { in: visitorIds } } });
      if (deleted.count !== visitorIds.length) throw new ConflictException('The selected visitors changed during deletion.');
      await tx.auditLog.create({ data: redactAuditData({ actorId, action: 'visitor_analytics.visitor_bulk_delete', module: 'visitor_analytics', entityId, before: counts, after: counts }) });
      return { success: true, deleted: counts, alreadyApplied: false };
    }, { timeout: 20_000, maxWait: 5_000 });
  }

  async list(q: VisitorManagementQueryDto, now = new Date()) {
    let range;
    let page;
    try { range = resolveReportRange(q, now); page = resolvePage(q.page, q.pageSize); }
    catch (error) { throw new BadRequestException(error instanceof ReportQueryError ? error.message : 'Invalid management query.'); }
    const sessionWhere = this.filters(q, range.from, range.to);
    const attributionWhere = this.attributionFilters(q);
    const term = q.q?.trim().slice(0, 120);
    const sort = q.sort ?? 'newest';
    let total = 0;
    let data: unknown[] = [];

    if (q.dataset === 'visitors') {
      const where: Prisma.AnalyticsVisitorWhereInput = {
        sessions: { some: { ...sessionWhere, ...(term ? { visitorId: { contains: term } } : {}) } },
        ...(term ? { id: { contains: term } } : {}),
      };
      [total, data] = await Promise.all([
        this.prisma.analyticsVisitor.count({ where }),
        this.prisma.analyticsVisitor.findMany({ where, orderBy: { lastSeenAt: sort === 'oldest' ? 'asc' : 'desc' }, skip: page.offset, take: page.pageSize,
          select: { id: true, firstSeenAt: true, lastSeenAt: true, sessionCount: true } }),
      ]);
    } else if (q.dataset === 'sessions' || q.dataset === 'campaign_attribution') {
      const where: Prisma.AnalyticsSessionWhereInput = {
        ...sessionWhere,
        ...(q.dataset === 'campaign_attribution' ? { AND: [{ OR: [{ utmSource: { not: null } }, { utmMedium: { not: null } }, { utmCampaign: { not: null } }] }] } : {}),
        ...(term ? { OR: [{ id: { contains: term } }, { landingPath: { contains: term, mode: 'insensitive' } }, { exitPath: { contains: term, mode: 'insensitive' } }] } : {}),
      };
      [total, data] = await Promise.all([
        this.prisma.analyticsSession.count({ where }),
        this.prisma.analyticsSession.findMany({ where, orderBy: this.order(sort), skip: page.offset, take: page.pageSize,
        select: {
            id: true, visitorId: true, startedAt: true, lastActivityAt: true, endedAt: true, durationSeconds: true, pageViewCount: true, eventCount: true,
            isNewVisitor: true, landingPath: true, exitPath: true, referrerUrl: true, referrerDomain: true, channel: true,
            utmSource: true, utmMedium: true, utmCampaign: true, utmTerm: true, utmContent: true, deviceType: true,
            browser: true, os: true, screenWidth: true, screenHeight: true, language: true, timezone: true,
            _count: { select: { attributedOrders: true } },
          } }),
      ]);
      data = (data as Array<Record<string, any>>).map((row) => ({ ...row, attributedOrderCount: row._count.attributedOrders, _count: undefined, referrerUrl: parseReferrer(row.referrerUrl).url }));
    } else if (q.dataset === 'page_views') {
      const where: Prisma.AnalyticsPageViewWhereInput = {
        viewedAt: { gte: range.from, lt: range.to }, session: { is: attributionWhere },
        ...(term ? { path: { contains: term, mode: 'insensitive' } } : {}),
      };
      [total, data] = await Promise.all([
        this.prisma.analyticsPageView.count({ where }),
        this.prisma.analyticsPageView.findMany({ where, orderBy: [{ viewedAt: sort === 'oldest' ? 'asc' : 'desc' }, { id: 'desc' }], skip: page.offset, take: page.pageSize,
          select: { id: true, sessionId: true, session: { select: { visitorId: true } }, sequence: true, path: true, url: true, title: true, referrerPath: true, viewedAt: true, durationMs: true } }),
      ]);
      data = (data as Array<Record<string, any>>).map((row) => {
        const safe = normalizePage(row.url) ?? normalizePage(row.path);
        return { ...row, path: normalizePage(row.path)?.path ?? '/', url: safe?.url ?? '/', title: cleanText(row.title, 200), referrerPath: row.referrerPath ? normalizePage(row.referrerPath)?.path ?? null : null };
      });
    } else {
      const eventTypes = q.dataset === 'product_interactions' ? PRODUCT_EVENTS : undefined;
      const where: Prisma.AnalyticsEventWhereInput = {
        occurredAt: { gte: range.from, lt: range.to }, session: { is: attributionWhere },
        ...(eventTypes ? { type: { in: eventTypes } } : {}),
        ...(term ? { OR: [{ type: { contains: term, mode: 'insensitive' } }, { path: { contains: term, mode: 'insensitive' } }] } : {}),
      };
      [total, data] = await Promise.all([
        this.prisma.analyticsEvent.count({ where }),
        this.prisma.analyticsEvent.findMany({ where, orderBy: [{ occurredAt: sort === 'oldest' ? 'asc' : 'desc' }, { id: 'desc' }], skip: page.offset, take: page.pageSize,
          select: { id: true, sessionId: true, session: { select: { visitorId: true } }, type: true, path: true, properties: true, occurredAt: true } }),
      ]);
      data = (data as Array<Record<string, any>>).map((row) => {
        const safe = sanitizeEvent(row.type, row.properties);
        return { ...row, path: row.path ? normalizePage(row.path)?.path ?? null : null, properties: safe.ok ? safe.properties : {} };
      });
    }

    return {
      success: true,
      range: { from: range.from.toISOString(), to: range.to.toISOString(), fromDate: range.fromDate, toDate: range.toDate, timezone: range.timezone },
      dataset: q.dataset,
      data,
      meta: { page: page.page, pageSize: page.pageSize, total, totalPages: Math.max(1, Math.ceil(total / page.pageSize)), returned: data.length, complete: page.offset + data.length >= total },
    };
  }

  async visitorDetail(visitorId: string, q: VisitorManagementQueryDto, now = new Date()) {
    let range;
    let page;
    try { range = resolveReportRange(q, now); page = resolvePage(q.page, q.pageSize); }
    catch (error) { throw new BadRequestException(error instanceof ReportQueryError ? error.message : 'Invalid visitor query.'); }
    const visitor = await this.prisma.analyticsVisitor.findUnique({ where: { id: visitorId }, select: { id: true, firstSeenAt: true, lastSeenAt: true, sessionCount: true } });
    if (!visitor) throw new NotFoundException('Visitor not found.');
    const sessionWhere = this.filters(q, range.from, range.to);
    const attributionWhere = this.attributionFilters(q);
    const [sessions, pageViews, events, counts] = await Promise.all([
      this.prisma.analyticsSession.findMany({ where: { visitorId, ...sessionWhere }, orderBy: this.order(q.sort), skip: page.offset, take: Math.min(page.pageSize, 50),
        select: { id: true, startedAt: true, lastActivityAt: true, endedAt: true, durationSeconds: true, pageViewCount: true, eventCount: true, landingPath: true, exitPath: true, channel: true, referrerUrl: true, referrerDomain: true, utmSource: true, utmMedium: true, utmCampaign: true, utmTerm: true, utmContent: true, deviceType: true, browser: true, os: true, screenWidth: true, screenHeight: true, language: true, timezone: true } }),
      this.prisma.analyticsPageView.findMany({ where: { viewedAt: { gte: range.from, lt: range.to }, session: { is: { visitorId, ...attributionWhere } } }, orderBy: { viewedAt: 'desc' }, take: 100,
        select: { id: true, sessionId: true, path: true, url: true, title: true, viewedAt: true, durationMs: true } }),
      this.prisma.analyticsEvent.findMany({ where: { occurredAt: { gte: range.from, lt: range.to }, session: { is: { visitorId, ...attributionWhere } } }, orderBy: { occurredAt: 'desc' }, take: 100,
        select: { id: true, sessionId: true, type: true, path: true, properties: true, occurredAt: true } }),
      this.visitorCounts(visitorId),
    ]);
    const deleteConfirmation = this.deleteConfirmation(visitorId, counts);
    return {
      success: true, visitor, counts, deleteConfirmation,
      sessions: sessions.map((row) => ({ ...row, referrerUrl: parseReferrer(row.referrerUrl).url })),
      pageViews: pageViews.map((row) => ({ ...row, path: normalizePage(row.path)?.path ?? '/', url: normalizePage(row.url)?.url ?? '/', title: cleanText(row.title, 200) })),
      events: events.map((row) => { const clean = sanitizeEvent(row.type, row.properties); return { ...row, path: row.path ? normalizePage(row.path)?.path ?? null : null, properties: clean.ok ? clean.properties : {} }; }),
      meta: { sessionPage: page.page, sessionPageSize: Math.min(page.pageSize, 50), sessionsReturned: sessions.length, pageViewsReturned: pageViews.length, eventsReturned: events.length, relatedRowsCapped: true },
    };
  }

  async deleteVisitor(visitorId: string, dto: VisitorDeleteDto, actorId: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('visitor-analytics-management-delete'))`;
      const expected = { visitors: dto.expectedVisitors, sessions: dto.expectedSessions, pageViews: dto.expectedPageViews, events: dto.expectedEvents };
      const confirmation = this.deleteConfirmation(visitorId, expected);
      if (dto.confirmation !== confirmation) throw new ConflictException('Visitor deletion confirmation is invalid. Reload visitor details before deleting.');
      const entityId = `visitor-delete:${confirmation}`;
      const prior = await tx.auditLog.findFirst({ where: { action: 'visitor_analytics.visitor_delete', module: 'visitor_analytics', entityId } });
      if (prior) return { success: true, deleted: prior.after, alreadyApplied: true };
      const visitor = await tx.analyticsVisitor.findUnique({ where: { id: visitorId }, select: { id: true } });
      if (!visitor) throw new NotFoundException('Visitor not found.');
      const [sessions, pageViews, events] = await Promise.all([
        tx.analyticsSession.count({ where: { visitorId } }),
        tx.analyticsPageView.count({ where: { session: { is: { visitorId } } } }),
        tx.analyticsEvent.count({ where: { session: { is: { visitorId } } } }),
      ]);
      const counts = { visitors: 1, sessions, pageViews, events };
      if (JSON.stringify(counts) !== JSON.stringify(expected)) {
        throw new ConflictException('Visitor data changed after preview. Reload visitor details before deleting.');
      }
      await tx.analyticsVisitor.delete({ where: { id: visitorId } });
      await tx.auditLog.create({ data: redactAuditData({ actorId, action: 'visitor_analytics.visitor_delete', module: 'visitor_analytics', entityId, before: counts, after: counts }) });
      return { success: true, deleted: counts, alreadyApplied: false };
    }, { timeout: 20_000, maxWait: 5_000 });
  }
}
