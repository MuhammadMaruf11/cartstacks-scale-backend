import { Controller, HttpCode, Post, Body, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { AnalyticsService } from './analytics.service';
import { TrackPageViewDto } from './dto/track-page-view.dto';
import { TrackProductEventDto } from './dto/track-product-event.dto';
import { ProductAnalyticsService } from './product-analytics.service';
import { Public } from '../../common/decorators/public.decorator';

@ApiTags('Analytics')
@Controller('analytics')
export class AnalyticsController {
  constructor(
    private readonly service: AnalyticsService,
    private readonly productAnalytics: ProductAnalyticsService,
  ) {}

  // Public storefront beacon — see FooterAnalyticsBeacon.tsx / usePageViewTracker
  // on the frontend. Rate-limited by the app's global ThrottlerGuard like every
  // other public endpoint (see app.module.ts).
  @Public()
  @Post('page-view')
  trackPageView(@Body() dto: TrackPageViewDto, @Req() req: Request) {
    return this.service.trackPageView(dto, {
      referrer: req.get('referer') || undefined,
      userAgent: req.get('user-agent') || undefined,
    });
  }

  // MINI PHASE 14A - public storefront beacon for product events (view / click / add-to-cart). Client-reported, so it is
  // validated against the catalogue, de-duplicated server-side (see product-analytics.policy.ts) and throttled per IP.
  @Public()
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @HttpCode(200)
  @Post('product-event')
  trackProductEvent(@Body() dto: TrackProductEventDto, @Req() req: Request) {
    return this.productAnalytics.track(dto, { userAgent: req.get('user-agent') || undefined });
  }
}
