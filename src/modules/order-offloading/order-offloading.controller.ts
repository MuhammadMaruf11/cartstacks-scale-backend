import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CreatePackageDto, DownloadQueryDto, OffloadSettingsDto, PackagesQueryDto, RestoreDto, SelectableOrdersQueryDto } from './dto/offloading.dto';
import { OrderOffloadingService } from './order-offloading.service';

// Authorization is enforced here on the server: admin-tier account + a granular key. Packages contain customer data, so
// BOTH keys are sensitive and are not granted to Staff by default (see the 11EH migration / permission catalog).
@ApiTags('Order offloading')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@Controller('order-offloading')
export class OrderOffloadingController {
  constructor(private readonly svc: OrderOffloadingService) {}

  @Get('overview') @RequirePermissions('orders.offload')
  overview() { return this.svc.overview(); }

  @Get('settings') @RequirePermissions('orders.offload')
  settings() { return this.svc.getSettings(); }

  @Put('settings') @RequirePermissions('orders.offload')
  updateSettings(@Body() dto: OffloadSettingsDto, @CurrentUser('id') actorId: string) {
    return this.svc.updateSettings({ enabled: dto.enabled, minAgeDays: dto.minAgeDays, batchSize: dto.batchSize }, actorId);
  }

  @Get('orders') @RequirePermissions('orders.offload')
  orders(@Query() q: SelectableOrdersQueryDto) { return this.svc.selectableOrders(q); }

  @Get('auto/preview') @RequirePermissions('orders.offload')
  autoPreview() { return this.svc.autoPreview(); }

  @Post('auto/run') @RequirePermissions('orders.offload')
  runAuto(@CurrentUser('id') actorId: string) { return this.svc.runAuto(actorId); }

  @Get('packages') @RequirePermissions('orders.offload')
  packages(@Query() q: PackagesQueryDto) { return this.svc.listPackages(q); }

  @Post('packages') @RequirePermissions('orders.offload')
  create(@Body() dto: CreatePackageDto, @CurrentUser('id') actorId: string) { return this.svc.createPackage(dto, actorId); }

  @Get('runs') @RequirePermissions('orders.offload')
  runs() { return this.svc.listRuns(); }

  @Get('packages/:id') @RequirePermissions('orders.offload')
  one(@Param('id', ParseUUIDPipe) id: string) { return this.svc.getPackage(id); }

  @Post('packages/:id/verify') @RequirePermissions('orders.offload')
  verify(@Param('id', ParseUUIDPipe) id: string) { return this.svc.verify(id); }

  @Post('packages/:id/offload') @RequirePermissions('orders.offload')
  offload(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') actorId: string) { return this.svc.offloadPackage(id, actorId); }

  @Post('packages/:id/restore') @RequirePermissions('orders.offload_restore')
  restore(@Param('id', ParseUUIDPipe) id: string, @Body() dto: RestoreDto, @CurrentUser('id') actorId: string) {
    return this.svc.restorePackage(id, dto.orderIds, actorId);
  }

  // File download uses @Res() so the global { success, data } envelope is not applied to the file; every failure is thrown
  // BEFORE the first byte, so a refused download is an ordinary JSON error.
  @Get('packages/:id/download') @RequirePermissions('orders.offload')
  async download(@Param('id', ParseUUIDPipe) id: string, @Query() q: DownloadQueryDto, @CurrentUser('id') actorId: string, @Res() res: Response) {
    const f = await this.svc.download(id, q.format ?? 'zip', q.file ?? 'orders', actorId);
    res.set({
      'Content-Type': f.contentType,
      'Content-Disposition': `attachment; filename="${f.fileName}"`,
      'Content-Length': String(f.body.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Archive-Source': f.source.toLowerCase(),
    });
    res.end(f.body);
  }
}
