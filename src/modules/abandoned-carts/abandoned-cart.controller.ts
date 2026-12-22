import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, UseGuards, BadRequestException } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AbandonedCartService } from './abandoned-cart.service';
import { AbandonedCartSettingsService } from './abandoned-cart.settings.service';
import { RecoveryTokenDto, SyncCartDto } from './dto/sync-cart.dto';
import { RequireModule } from '../platform-features/module-enabled.decorator';

// ADMIN. Every route needs its own permission (enforced server-side by the global PermissionsGuard); the Roles line is
// only the "is this a back-office token at all" gate shared by every admin controller. Super Admin resolves to all keys.
@ApiTags('Abandoned carts')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@RequireModule('abandoned_carts')
@Controller('abandoned-carts')
export class AbandonedCartController {
  constructor(
    private readonly service: AbandonedCartService,
    private readonly settings: AbandonedCartSettingsService,
  ) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('abandoned_carts.view')
  @Get('stats')
  stats(@Query() q: { dateFrom?: string; dateTo?: string }) {
    return this.service.stats(q);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('abandoned_carts.view')
  @Get('settings')
  getSettings() {
    return this.settings.get();
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('abandoned_carts.manage')
  @Put('settings')
  async putSettings(@Body() body: Record<string, unknown>) {
    const r = await this.settings.update(body);
    if (!r.ok) throw new BadRequestException({ message: 'Invalid settings', errors: r.errors });
    return r.value;
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('abandoned_carts.view')
  @Get()
  list(@Query() q: Record<string, string>) {
    return this.service.list(q as never);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('abandoned_carts.manage')
  @HttpCode(200)
  @Post('emails/:emailId/retry')
  retry(@Param('emailId') emailId: string, @CurrentUser('id') actorId: string) {
    return this.service.retryEmail(emailId, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('abandoned_carts.view')
  @Get(':id')
  detail(@Param('id') id: string) {
    return this.service.detail(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('abandoned_carts.send_recovery')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(200)
  @Post(':id/send')
  send(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.service.queueManualSend(id, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('abandoned_carts.manage')
  @HttpCode(200)
  @Post(':id/disable')
  disable(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.service.disable(id, actorId);
  }
}

// STOREFRONT. peek is public (a link click before login); redeem and sync need the customer's own verified JWT.
@ApiTags('Cart recovery')
@Controller('cart-recovery')
export class CartRecoveryController {
  constructor(private readonly service: AbandonedCartService) {}

  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @HttpCode(200)
  @Post('peek')
  peek(@Body() dto: RecoveryTokenDto) {
    return this.service.peek(dto.token);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Roles(Role.CUSTOMER)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('redeem')
  redeem(@Body() dto: RecoveryTokenDto, @CurrentUser('id') userId: string) {
    return this.service.redeem(dto.token, userId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Roles(Role.CUSTOMER)
  @Throttle({ default: { limit: 40, ttl: 60_000 } })
  @Put('sync')
  sync(@Body() dto: SyncCartDto, @CurrentUser() user: { id: string; role?: string }) {
    return this.service.syncCart(user, dto.items);
  }
}
