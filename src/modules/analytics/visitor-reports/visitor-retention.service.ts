import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { normalizeCampaignFilter, resolveVisitorRetentionCutoff, visitorRetentionConfirmation, visitorRetentionDays } from './visitor-retention.policy';
import { redactAuditData } from '../../rbac/audit-redact.util';

@Injectable()
export class VisitorRetentionService {
  constructor(private readonly prisma: PrismaService) {}

  private async countEligible(db: Pick<Prisma.TransactionClient, 'analyticsVisitor' | 'analyticsSession' | 'analyticsPageView' | 'analyticsEvent'>, cutoff: Date, campaign: string | null) {
    const eligible = this.sessionWhere(cutoff, campaign);
    const [visitors, sessions, pageViews, events] = await Promise.all([
      db.analyticsVisitor.count({ where: { lastSeenAt: { lt: cutoff }, sessions: { some: eligible, every: eligible } } }),
      db.analyticsSession.count({ where: eligible }),
      db.analyticsPageView.count({ where: { session: { is: eligible } } }),
      db.analyticsEvent.count({ where: { session: { is: eligible } } }),
    ]);
    return { visitors, sessions, pageViews, events };
  }

  private resolve(input: { before?: string; campaign?: string }, now = new Date()) {
    try {
      return {
        cutoff: resolveVisitorRetentionCutoff(input.before, now),
        campaign: normalizeCampaignFilter(input.campaign),
        retentionDays: visitorRetentionDays(),
      };
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid retention policy input.');
    }
  }

  private sessionWhere(cutoff: Date, campaign: string | null) {
    return {
      startedAt: { lt: cutoff },
      lastActivityAt: { lt: cutoff },
      ...(campaign !== null ? { utmCampaign: campaign } : {}),
    };
  }

  async preview(input: { before?: string; campaign?: string }, now = new Date()) {
    const { cutoff, campaign, retentionDays } = this.resolve(input, now);
    const counts = await this.countEligible(this.prisma, cutoff, campaign);
    return {
      success: true,
      policy: { retentionDays, cutoff: cutoff.toISOString(), campaign: campaign ?? 'all campaigns' },
      counts,
      confirmationToken: visitorRetentionConfirmation(cutoff, campaign, counts),
      cleanup: { requiresSuperAdmin: true, requiresExactCountConfirmation: true, cascades: ['sessions', 'page_views', 'events'] },
    };
  }

  async cleanup(input: {
    before?: string; campaign?: string; confirm: true; confirmation: string;
    expectedVisitors: number; expectedSessions: number; expectedPageViews: number; expectedEvents: number;
  }, actorId: string, now = new Date()) {
    if (!actorId) throw new BadRequestException('A verified administrator is required.');
    const { cutoff, campaign, retentionDays } = this.resolve(input, now);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('visitor-analytics-retention'))`;
      const expected = { visitors: input.expectedVisitors, sessions: input.expectedSessions, pageViews: input.expectedPageViews, events: input.expectedEvents };
      const token = visitorRetentionConfirmation(cutoff, campaign, expected);
      if (input.confirmation !== token) throw new ConflictException('The confirmation does not match this preview. Preview again before cleanup.');
      const entityId = `retention:${token}`;
      const prior = await tx.auditLog.findFirst({ where: { action: 'visitor_analytics.retention_cleanup', module: 'visitor_analytics', entityId } });
      if (prior) {
        const result = prior.after as Record<string, number>;
        return { success: true, cutoff: cutoff.toISOString(), campaign, deleted: { visitors: result.deletedVisitors, sessions: result.deletedSessions, pageViews: result.deletedPageViews, events: result.deletedEvents }, retrySafe: true, alreadyApplied: true };
      }
      const counts = await this.countEligible(tx, cutoff, campaign);
      if (JSON.stringify(counts) !== JSON.stringify(expected)) {
        throw new ConflictException('Visitor data changed after preview. Run preview again before cleanup.');
      }
      const eligible = this.sessionWhere(cutoff, campaign);
      const visitors = await tx.analyticsVisitor.deleteMany({
        where: { lastSeenAt: { lt: cutoff }, sessions: { some: eligible, every: eligible } },
      });
      const sessions = await tx.analyticsSession.deleteMany({ where: eligible });
      await tx.auditLog.create({
        data: redactAuditData({
          actorId,
          action: 'visitor_analytics.retention_cleanup',
          module: 'visitor_analytics',
          entityId,
          before: { cutoff: cutoff.toISOString(), campaign, retentionDays },
          after: { ...counts, deletedVisitors: visitors.count, deletedSessions: counts.sessions, deletedPageViews: counts.pageViews, deletedEvents: counts.events },
        }),
      });
      return {
        success: true,
        cutoff: cutoff.toISOString(),
        campaign,
        deleted: { visitors: visitors.count, sessions: counts.sessions, pageViews: counts.pageViews, events: counts.events },
        retrySafe: true,
      };
    }, { timeout: 20_000, maxWait: 5_000 });
  }
}
