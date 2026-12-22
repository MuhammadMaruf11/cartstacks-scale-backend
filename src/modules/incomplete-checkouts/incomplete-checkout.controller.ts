import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { IncompleteCheckoutService } from './incomplete-checkout.service';
import { IncompleteCheckoutSettingsService } from './incomplete-checkout.settings.service';
import { CheckoutRecoveryTokenDto, TrackCheckoutDto } from './dto/track-checkout.dto';
import { RequireModule } from '../platform-features/module-enabled.decorator';

// ADMIN. Every route needs its own permission (enforced server-side by the global PermissionsGuard); the Roles line is only
// the "is this a back-office token at all" gate shared by every admin controller. Super Admin resolves to all keys.
// Route order matters: the fixed paths (stats, settings, emails/:id/retry) are declared before ':id'.
@ApiTags('Incomplete checkouts')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@RequireModule('incomplete_checkouts')
@Controller('incomplete-checkouts')
export class IncompleteCheckoutController {
  constructor(
    private readonly service: IncompleteCheckoutService,
    private readonly settings: IncompleteCheckoutSettingsService,
  ) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('incomplete_checkouts.view')
  @Get('stats')
  stats(@Query() q: { dateFrom?: string; dateTo?: string }) {
    return this.service.stats(q);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('incomplete_checkouts.view')
  @Get('settings')
  getSettings() {
    return this.settings.get();
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('incomplete_checkouts.manage')
  @Put('settings')
  async putSettings(@Body() body: Record<string, unknown>) {
    const r = await this.settings.update(body);
    if (!r.ok) throw new BadRequestException({ message: 'Invalid settings', errors: r.errors });
    return r.value;
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('incomplete_checkouts.view')
  @Get()
  list(@Query() q: Record<string, string>) {
    return this.service.list(q as never);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('incomplete_checkouts.manage')
  @HttpCode(200)
  @Post('emails/:emailId/retry')
  retry(@Param('emailId') emailId: string, @CurrentUser('id') actorId: string) {
    return this.service.retryEmail(emailId, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('incomplete_checkouts.view')
  @Get(':id')
  detail(@Param('id') id: string) {
    return this.service.detail(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('incomplete_checkouts.send_recovery')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(200)
  @Post(':id/send')
  send(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.service.queueManualSend(id, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('incomplete_checkouts.manage')
  @HttpCode(200)
  @Post(':id/disable')
  disable(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.service.disable(id, actorId);
  }
}

// STOREFRONT (public, rate-limited; every limit is <= 30/min so it is shared across instances through PostgreSQL).
// A guest request proceeds with no identity; a signed-in customer is identified ONLY by the verified JWT.
@ApiTags('Checkout recovery')
@Controller('checkout-recovery')
export class CheckoutRecoveryController {
  constructor(private readonly service: IncompleteCheckoutService) {}

  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(200)
  @Post('track')
  track(@Body() dto: TrackCheckoutDto, @CurrentUser() user?: { id: string; role?: string } | null) {
    return this.service.track(dto, user ?? null);
  }

  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(200)
  @Post('peek')
  peek(@Body() dto: CheckoutRecoveryTokenDto) {
    return this.service.peek(dto.token);
  }

  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('redeem')
  redeem(@Body() dto: CheckoutRecoveryTokenDto, @CurrentUser() user?: { id: string; role?: string } | null) {
    return this.service.redeem(dto.token, user ?? null);
  }
}
