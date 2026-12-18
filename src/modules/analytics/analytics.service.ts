import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { TrackPageViewDto } from './dto/track-page-view.dto';

@Injectable()
export class AnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  // Feeds `PageViewEvent`, which `DashboardService.getVisitorAnalytics()` /
  // `getTopViewedProducts()` already read from. Previously nothing ever
  // wrote to this table, so those dashboard numbers were always zero.
  async trackPageView(
    dto: TrackPageViewDto,
    meta: { referrer?: string; userAgent?: string },
  ) {
    await this.prisma.pageViewEvent.create({
      data: {
        path: dto.path,
        sessionId: dto.sessionId,
        referrer: meta.referrer?.slice(0, 2048) || null,
        userAgent: meta.userAgent?.slice(0, 512) || null,
      },
    });
    // Intentionally no return payload — the beacon on the frontend doesn't
    // read the response body.
    return { success: true };
  }
}
