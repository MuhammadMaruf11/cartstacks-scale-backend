import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import type { VisitorExportAuditDto } from './dto/visitor-data-export-query.dto';
import { cleanText, normalizePage, parseReferrer, sanitizeEvent } from '../visitor-tracking/visitor-tracking.policy';
import type { VisitorDataExportQueryDto } from './dto/visitor-data-export-query.dto';
import { resolvePage, resolveReportRange, ReportQueryError, type PageParams, type ReportRange } from './visitor-report.policy';
import { redactAuditData } from '../../rbac/audit-redact.util';

type Dataset = 'visitors' | 'sessions' | 'page_views' | 'events' | 'campaign_attribution' | 'product_interactions';
const PRODUCT_EVENT_TYPES = ['product_view', 'product_click', 'product_compare', 'add_to_cart', 'remove_from_cart'];

/** Privacy-limited, paginated export. IDs are internal pseudonymous join keys; visitor/session browser keys and customer IDs are never exported. */
@Injectable()
export class VisitorDataExportService {
  constructor(private readonly prisma: PrismaService) {}

  async audit(dto: VisitorExportAuditDto, actorId: string) {
    const from = new Date(`${dto.fromDate}T00:00:00.000Z`);
    const to = new Date(`${dto.toDate}T00:00:00.000Z`);
    if (!actorId || !Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from > to) {
      throw new BadRequestException('Invalid export audit metadata.');
    }
    await this.prisma.auditLog.create({ data: redactAuditData({
      actorId, action: 'visitor_analytics.data_export', module: 'visitor_analytics',
      entityId: `export:${dto.dataset}:${dto.fromDate}:${dto.toDate}`,
      after: { dataset: dto.dataset, format: dto.format, recordCount: dto.recordCount, fromDate: dto.fromDate, toDate: dto.toDate, complete: true },
    }) });
    return { success: true };
  }

  async page(q: VisitorDataExportQueryDto, now = new Date()) {
    let range: ReportRange;
    let paging: PageParams;
    try {
      range = resolveReportRange(q, now);
      paging = resolvePage(q.page, q.pageSize);
    } catch (error) {
      throw new BadRequestException(error instanceof ReportQueryError ? error.message : 'Invalid export range or pagination.');
    }
    const w = { gte: range.from, lt: range.to };
    const dataset = q.dataset as Dataset;
    const term = q.q?.trim().slice(0, 120);
    const attributionFilter = {
      ...(q.campaign ? { utmCampaign: { contains: q.campaign.slice(0, 100), mode: 'insensitive' as const } } : {}),
      ...(q.source ? { utmSource: { contains: q.source.slice(0, 100), mode: 'insensitive' as const } } : {}),
      ...(q.medium ? { utmMedium: { contains: q.medium.slice(0, 100), mode: 'insensitive' as const } } : {}),
    };
    const sessionFilter = { startedAt: w, ...attributionFilter };
    let total: number;
    let data: unknown[];
    if (dataset === 'visitors') {
      const where = { sessions: { some: sessionFilter }, ...(term ? { id: { contains: term } } : {}) };
      [total, data] = await Promise.all([
        this.prisma.analyticsVisitor.count({ where }),
        this.prisma.analyticsVisitor.findMany({
          where, orderBy: { id: 'asc' }, skip: paging.offset, take: paging.pageSize,
          select: { id: true, firstSeenAt: true, lastSeenAt: true, sessionCount: true },
        }),
      ]);
    } else if (dataset === 'sessions' || dataset === 'campaign_attribution') {
      const where = { ...sessionFilter, ...(dataset === 'campaign_attribution' ? { AND: [{ OR: [{ utmSource: { not: null } }, { utmMedium: { not: null } }, { utmCampaign: { not: null } }] }] } : {}), ...(term ? { OR: [{ id: { contains: term } }, { landingPath: { contains: term, mode: 'insensitive' as const } }, { exitPath: { contains: term, mode: 'insensitive' as const } }] } : {}) };
      [total, data] = await Promise.all([
        this.prisma.analyticsSession.count({ where }),
        this.prisma.analyticsSession.findMany({
          where, orderBy: [{ startedAt: 'asc' }, { id: 'asc' }], skip: paging.offset, take: paging.pageSize,
          select: {
            id: true, visitorId: true, startedAt: true, lastActivityAt: true, endedAt: true, durationSeconds: true, pageViewCount: true, eventCount: true,
            isNewVisitor: true, landingPath: true, exitPath: true, referrerUrl: true, referrerDomain: true, channel: true,
            utmSource: true, utmMedium: true, utmCampaign: true, utmTerm: true, utmContent: true,
            deviceType: true, browser: true, os: true, screenWidth: true, screenHeight: true, language: true, timezone: true, country: true, consentBasis: true,
            ...(dataset === 'campaign_attribution' ? { _count: { select: { attributedOrders: true } } } : {}),
          },
        }),
      ]);
    } else if (dataset === 'page_views') {
      const where = { viewedAt: w, session: { is: attributionFilter }, ...(term ? { path: { contains: term, mode: 'insensitive' as const } } : {}) };
      [total, data] = await Promise.all([
        this.prisma.analyticsPageView.count({ where }),
        this.prisma.analyticsPageView.findMany({
          where, orderBy: [{ viewedAt: 'asc' }, { id: 'asc' }], skip: paging.offset, take: paging.pageSize,
          select: { id: true, sessionId: true, sequence: true, path: true, url: true, title: true, referrerPath: true, viewedAt: true, durationMs: true },
        }),
      ]);
    } else {
      const where = { occurredAt: w, session: { is: attributionFilter }, ...(dataset === 'product_interactions' ? { type: { in: PRODUCT_EVENT_TYPES } } : {}), ...(term ? { OR: [{ type: { contains: term, mode: 'insensitive' as const } }, { path: { contains: term, mode: 'insensitive' as const } }] } : {}) };
      [total, data] = await Promise.all([
        this.prisma.analyticsEvent.count({ where }),
        this.prisma.analyticsEvent.findMany({
          where, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }], skip: paging.offset, take: paging.pageSize,
          select: { id: true, sessionId: true, type: true, path: true, properties: true, occurredAt: true },
        }),
      ]);
    }
    if (dataset === 'sessions' || dataset === 'campaign_attribution') {
      data = (data as any[]).map((row) => ({ ...row, ...(row._count ? { attributedOrderCount: row._count.attributedOrders } : {}), _count: undefined, referrerUrl: parseReferrer(row.referrerUrl).url }));
    } else if (dataset === 'page_views') {
      data = (data as any[]).map((row) => {
        const safe = normalizePage(row.url) ?? normalizePage(row.path);
        return { ...row, path: normalizePage(row.path)?.path ?? '/', url: safe?.url ?? '/', title: cleanText(row.title, 200), referrerPath: row.referrerPath ? normalizePage(row.referrerPath)?.path ?? null : null };
      });
    } else if (dataset === 'events') {
      data = (data as any[]).map((row) => {
        const clean = sanitizeEvent(row.type, row.properties);
        return { ...row, path: row.path ? normalizePage(row.path)?.path ?? null : null, properties: clean.ok ? clean.properties : {} };
      });
    }
    return {
      success: true,
      range: { preset: range.preset, from: range.from.toISOString(), to: range.to.toISOString(), fromDate: range.fromDate, toDate: range.toDate, timezone: range.timezone, utcOffset: range.utcOffset },
      dataset,
      data,
      meta: { page: paging.page, pageSize: paging.pageSize, total, totalPages: Math.max(1, Math.ceil(total / paging.pageSize)), returned: data.length, complete: paging.offset + data.length >= total },
    };
  }
}
