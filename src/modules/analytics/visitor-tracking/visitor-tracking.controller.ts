import { Body, Controller, HttpCode, Logger, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { Public } from '../../../common/decorators/public.decorator';
import { OptionalJwtAuthGuard } from '../../../common/guards/optional-jwt-auth.guard';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { CollectDto } from './dto/collect.dto';
import { VisitorTrackingService } from './visitor-tracking.service';
import { parseCountryHeader } from './visitor-tracking.policy';

// PHASE 04 - public collector for the storefront tracker (src/lib/visitorTracker.ts on the frontend).
//  - write-only: there is NO read route here; reporting belongs to Phase 05 and will require visitor_analytics.view;
//  - 32 KB body limit (main.ts) + max 25 items per batch + per-IP throttle;
//  - OptionalJwtAuthGuard: a logged-in customer's id comes from the verified JWT, never from the body; guests just proceed;
//  - NEVER fails the storefront: an internal error is logged and answered with { success: false } (HTTP 200).
@ApiTags('Analytics')
@Controller('analytics')
export class VisitorTrackingController {
  private readonly logger = new Logger(VisitorTrackingController.name);

  constructor(private readonly service: VisitorTrackingService) {}

  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ default: { limit: 90, ttl: 60_000 } })
  @HttpCode(200)
  @Post('collect')
  async collect(@Body() dto: CollectDto, @Req() req: Request, @CurrentUser('id') userId?: string) {
    try {
      const origin = req.get('origin');
      const ownHosts: string[] = [];
      try { if (origin) ownHosts.push(new URL(origin).hostname); } catch { /* malformed Origin: ignored */ }
      // Country: only from a CDN header and only when the operator opted in. The IP address is never read here.
      const country = /^(1|true|yes)$/i.test(process.env.VISITOR_TRACKING_TRUST_COUNTRY_HEADER ?? '')
        ? parseCountryHeader(req.get('cf-ipcountry') ?? req.get('x-vercel-ip-country'))
        : null;
      const r = await this.service.collect({
        visitorKey: dto.visitorId,
        sessionKey: dto.sessionId,
        consent: dto.consent,
        items: dto.items,
        screenWidth: dto.screenWidth,
        screenHeight: dto.screenHeight,
        language: dto.language,
        timezone: dto.timezone,
        userId: userId ?? null,
        userAgent: req.get('user-agent') ?? undefined,
        ownHosts,
        country,
      });
      // The global response interceptor supplies { success: true, data }.
      // Only the (possibly rotated) session key is useful to the browser; counts stay server-side.
      return { accepted: r.accepted, sessionId: r.sessionKey, acknowledged: r.acknowledged };
    } catch (err) {
      const detail = err instanceof Prisma.PrismaClientKnownRequestError ? `prisma_${err.code}` : err instanceof Error ? err.name : 'unknown_error';
      this.logger.warn(`collect failed (${detail})`);
      // Keep HTTP 200 for storefront reliability; accepted:false makes the
      // standard response envelope unambiguously retryable by the client.
      return { accepted: false };
    }
  }
}
