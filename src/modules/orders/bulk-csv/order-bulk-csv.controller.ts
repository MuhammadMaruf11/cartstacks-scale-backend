import {
  Body, Controller, DefaultValuePipe, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Query, Res, UploadedFile, UseGuards, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequireAllPermissions } from '../../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { OrderBulkCsvService } from './order-bulk-csv.service';
import { BULK_MAX_BYTES } from './order-bulk-csv.util';
import { RevalidateOrderBulkDto } from './dto/revalidate-order-bulk.dto';

// 11EF. Registered BEFORE OrdersController in OrdersModule so "orders/bulk-csv" is never captured by "orders/:id".
// Every route needs orders.import (guard here AND again inside the service). Each order additionally needs the permission of
// the action it performs (orders.update / orders.edit_pricing / orders.delete / per-status keys): checked at preview and again
// when the order is executed.
@ApiTags('Orders - Bulk CSV')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('orders/bulk-csv')
export class OrderBulkCsvController {
  constructor(private readonly bulk: OrderBulkCsvService) {}

  private sendCsv(res: Response, fileName: string, csv: string) {
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'no-store',
    });
    res.send(csv);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get('template')
  template(@Res() res: Response) {
    const t = this.bulk.template();
    this.sendCsv(res, t.fileName, t.csv);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get('sample')
  async sample(@Res() res: Response, @CurrentUser('id') userId: string) {
    const t = await this.bulk.sample(userId);
    this.sendCsv(res, t.fileName, t.csv);
  }

  // Column-by-column help + what CREATE / UPDATE / DELETE do, for the upload page.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get('guide')
  guide() {
    return this.bulk.guide();
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post('preview')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: BULK_MAX_BYTES, files: 1 } }))
  preview(@UploadedFile() file: { originalname?: string; buffer?: Buffer }, @CurrentUser('id') userId: string) {
    return this.bulk.preview(file, userId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get('batches')
  list(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
    @CurrentUser('id') userId: string,
  ) {
    return this.bulk.listBatches(page, limit, userId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get('batches/:id')
  get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string) {
    return this.bulk.getBatch(id, userId, true);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post('batches/:id/revalidate')
  @HttpCode(200)
  revalidate(@Param('id', ParseUUIDPipe) id: string, @Body() body: RevalidateOrderBulkDto, @CurrentUser('id') userId: string) {
    return this.bulk.revalidate(id, userId, body);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post('batches/:id/confirm')
  @HttpCode(200)
  confirm(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string) {
    return this.bulk.confirm(id, userId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post('batches/:id/retry')
  @HttpCode(200)
  retry(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string) {
    return this.bulk.retry(id, userId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post('batches/:id/discard')
  @HttpCode(200)
  discard(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string) {
    return this.bulk.discard(id, userId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get('batches/:id/error-report.csv')
  async errorReport(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string, @Res() res: Response) {
    const r = await this.bulk.errorReport(id, userId);
    this.sendCsv(res, r.fileName, r.csv);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get('batches/:id/failed-rows.csv')
  async failedRows(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string, @Res() res: Response) {
    const r = await this.bulk.failedRows(id, userId);
    this.sendCsv(res, r.fileName, r.csv);
  }
}
