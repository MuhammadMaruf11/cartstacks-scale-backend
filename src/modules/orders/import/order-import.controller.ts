// PHASE 11EK NOTE: DEPRECATED for the admin UI. The single "Bulk CSV Orders" page (orders/bulk-csv) replaced the adapter-based
// "Import Orders" screen. These routes remain for API clients and for batches already stored; no new screen uses them.
import {
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequireAllPermissions } from '../../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { OrderImportService } from './order-import.service';
import { IMPORT_MAX_BYTES } from './order-import-file.util';
import { PreviewOrderImportDto } from './dto/preview-order-import.dto';
import {
  ORDER_IMPORT_SAMPLE_FILE,
  ORDER_IMPORT_TEMPLATE_FILE,
  orderImportSampleCsv,
  orderImportTemplateCsv,
} from './order-import-template.util';

// Registered BEFORE OrdersController in OrdersModule so "orders/imports" is never captured by "orders/:id".
// Every route needs orders.import (enforced here by the guard AND again inside OrderImportService).
@ApiTags('Orders - Import')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('orders/imports')
export class OrderImportController {
  constructor(private readonly imports: OrderImportService) {}

  private sendCsv(res: Response, fileName: string, csv: string) {
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'no-store',
    });
    res.send(csv);
  }

  // PHASE 11DC - static downloads (no database access, nothing is imported). Declared before ':id' so they are never
  // captured by it.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get('template')
  template(@Res() res: Response) {
    this.sendCsv(res, ORDER_IMPORT_TEMPLATE_FILE, orderImportTemplateCsv());
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get('sample')
  sample(@Res() res: Response) {
    this.sendCsv(res, ORDER_IMPORT_SAMPLE_FILE, orderImportSampleCsv());
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get('adapters')
  adapters() {
    return this.imports.listAdapters();
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post('preview')
  @HttpCode(200)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: IMPORT_MAX_BYTES, files: 1, fields: 5 } }))
  preview(
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: PreviewOrderImportDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.imports.preview(file, dto.adapter, dto.sourceName, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get()
  list(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
    @CurrentUser('id') actorId: string,
  ) {
    return this.imports.listBatches(page, limit, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get(':id')
  get(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.imports.getBatch(id, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get(':id/rows')
  rows(
    @Param('id') id: string,
    @Query('status') status: string | undefined,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @CurrentUser('id') actorId: string,
  ) {
    return this.imports.getRows(id, { status, page, limit }, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post(':id/confirm')
  @HttpCode(200)
  confirm(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.imports.confirm(id, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post(':id/retry')
  @HttpCode(200)
  retry(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.imports.retryFailed(id, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post(':id/discard')
  @HttpCode(200)
  discard(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.imports.cancelPreview(id, actorId);
  }
}
