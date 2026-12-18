import {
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
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequireAllPermissions, RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { ProductImportService } from './product-import.service';
import { IMPORT_MAX_BYTES } from './product-import.util';

// PHASE 11B. Registered BEFORE BulkUploadController / ProductsController in BulkUploadModule. Every route needs
// products.import (enforced by the guard here AND again inside ProductImportService); writing a row additionally needs
// products.create / products.update (and the flag permissions for flag columns) — checked per row in the service.
// CSV downloads use @Res() so the global { success, data } envelope is not applied to the file.
@ApiTags('Products - CSV Import')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('products/bulk-upload')
export class ProductImportController {
  constructor(private readonly imports: ProductImportService) {}

  private sendCsv(res: Response, fileName: string, csv: string) {
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'no-store',
    });
    res.send(csv);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.import')
  @Get('template')
  template(@Res() res: Response) {
    this.sendCsv(res, 'cartstacks-scale-products-template.csv', this.imports.template());
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.import')
  @Get('sample')
  async sample(@Res() res: Response) {
    // generated from the real catalogue so it passes the same preview/confirm pipeline as any uploaded file
    this.sendCsv(res, 'cartstacks-scale-products-sample.csv', await this.imports.sample());
  }

  // Field guide: needed by whoever may import OR export (the screen shows it to both).
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.import', 'products.export')
  @Get('field-guide')
  fieldGuide() {
    return this.imports.guide();
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.import')
  @Post('preview')
  @HttpCode(200)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: IMPORT_MAX_BYTES, files: 1, fields: 2 } }))
  preview(
    @UploadedFile() file: { buffer: Buffer; originalname?: string; mimetype?: string } | undefined,
    @CurrentUser('id') actorId: string,
  ) {
    return this.imports.preview(file, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.import')
  @Get('imports')
  list(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
  ) {
    return this.imports.listBatches(page, limit);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.import')
  @Get('imports/:id')
  get(@Param('id') id: string) {
    return this.imports.getBatch(id, true);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.import')
  @Get('imports/:id/rows')
  rows(
    @Param('id') id: string,
    @Query('status') status: string | undefined,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
  ) {
    return this.imports.getRows(id, { status, page, limit });
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.import')
  @Get('imports/:id/failed-rows.csv')
  async failedRows(@Param('id') id: string, @Res() res: Response) {
    const f = await this.imports.failedCsv(id);
    this.sendCsv(res, f.fileName, f.csv);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.import')
  @Get('imports/:id/error-report.csv')
  async errorReport(@Param('id') id: string, @Res() res: Response) {
    const f = await this.imports.errorReportCsv(id);
    this.sendCsv(res, f.fileName, f.csv);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.import')
  @Post('imports/:id/confirm')
  @HttpCode(200)
  confirm(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.imports.confirm(id, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.import')
  @Post('imports/:id/retry')
  @HttpCode(200)
  retry(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.imports.retryFailed(id, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.import')
  @Post('imports/:id/discard')
  @HttpCode(200)
  discard(@Param('id') id: string) {
    return this.imports.discard(id);
  }
}
