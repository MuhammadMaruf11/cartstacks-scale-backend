import { BadRequestException, Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator';
import { MarketingConsentService } from './marketing-consent.service';
import { UnsubscribeDto } from './dto/unsubscribe.dto';

const INVALID = 'This unsubscribe link is invalid or incomplete.';

/**
 * Public, login-free unsubscribe. Deliberately small:
 *  - GET /unsubscribe/info only DESCRIBES a token (channel + masked address); it never changes anything, because
 *    mail scanners and link prefetchers open GET links.
 *  - POST /unsubscribe performs it after the person pressed the button on the confirmation page.
 *  - POST /unsubscribe/one-click is the RFC 8058 endpoint mail clients call straight from List-Unsubscribe.
 * No endpoint accepts a raw e-mail address or phone number, so none can be used to probe who is subscribed.
 */
@ApiTags('Unsubscribe')
@Controller('unsubscribe')
export class UnsubscribeController {
  constructor(private readonly consent: MarketingConsentService) {}

  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('info')
  info(@Query('t') token?: string) {
    return this.consent.tokenInfo(token);
  }

  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(200)
  @Post()
  async confirm(@Body() dto: UnsubscribeDto) {
    const r = await this.consent.unsubscribeWithToken(dto.token, 'unsubscribe_link');
    if (!r.ok) throw new BadRequestException(INVALID);
    return { ok: true, channel: r.channel, alreadyUnsubscribed: r.alreadyUnsubscribed };
  }

  // Mail providers (e.g. Gmail) call this from shared IP ranges, so the per-IP limit is much higher.
  @Public()
  @Throttle({ default: { limit: 300, ttl: 60_000 } })
  @HttpCode(200)
  @Post('one-click')
  async oneClick(@Query('t') token?: string) {
    const r = await this.consent.unsubscribeWithToken(token, 'one_click');
    if (!r.ok) throw new BadRequestException(INVALID);
    return { ok: true };
  }
}
