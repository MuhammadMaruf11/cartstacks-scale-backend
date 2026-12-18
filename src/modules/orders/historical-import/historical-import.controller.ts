import {
  Body, Controller, DefaultValuePipe, Get, HttpCode, Param, ParseIntPipe, Post, Query, UploadedFile, UseGuards, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequireAllPermissions } from '../../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { HistoricalOrderImportService } from './historical-import.service';
import { HISTORICAL_MAX_BYTES } from './historical-import.options';
import { PreviewHistoricalImportDto } from './dto/preview-historical-import.dto';
import { DiscardHistoricalImportDto } from './dto/discard-historical-import.dto';

// PHASE 08A. Registered BEFORE OrdersController in OrdersModule so "orders/historical-imports" is never captured by "orders/:id".
// Every route needs orders.import (enforced here by the guard AND again inside HistoricalOrderImportService).
// Separate from "orders/imports" (third-party CSV) and "orders/bulk-csv" (Order CSV Bulk Management): neither is touched.
@ApiTags('Orders - Historical import')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('orders/historical-imports')
export class HistoricalOrderImportController {
  constructor(private readonly imports: HistoricalOrderImportService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get('defaults')
  defaults(@CurrentUser('id') actorId: string) {
    return this.imports.defaults(actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Get('sample')
  sample(@CurrentUser('id') actorId: string) {
    return this.imports.sample(actorId);
  }

  // multipart: `file` (JSON bundle / JSON array / NDJSON) + `options` (JSON string). Writes NOTHING to orders.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post('preview')
  @HttpCode(200)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: HISTORICAL_MAX_BYTES, files: 1, fields: 3 } }))
  preview(@UploadedFile() file: Express.Multer.File, @Body() dto: PreviewHistoricalImportDto, @CurrentUser('id') actorId: string) {
    return this.imports.preview(file, dto.options, actorId);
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

  // PHASE 08C: continue an INTERRUPTED batch (imports only rows still waiting; never recreates an imported order)
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post(':id/resume')
  @HttpCode(200)
  resume(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.imports.resume(id, actorId);
  }

  // PHASE 08C: retry ONE failed row of the batch (the batch lease prevents concurrent retries)
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post(':id/rows/:rowId/retry')
  @HttpCode(200)
  retryRow(@Param('id') id: string, @Param('rowId') rowId: string, @CurrentUser('id') actorId: string) {
    return this.imports.retryRow(id, rowId, actorId);
  }

  // a preview needs no body; a batch that was already started needs { confirm: true } (PHASE 08C)
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post(':id/discard')
  @HttpCode(200)
  discard(@Param('id') id: string, @Body() dto: DiscardHistoricalImportDto, @CurrentUser('id') actorId: string) {
    return this.imports.cancelPreview(id, actorId, { confirm: dto?.confirm === true });
  }
}
