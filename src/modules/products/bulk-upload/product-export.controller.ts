import { Body, Controller, HttpCode, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequireAllPermissions } from '../../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import type { ExportRequest } from './product-export.service';
import { ProductExportService } from './product-export.service';

// PHASE 12A. Needs products.export AND products.view (an export shows what the product list shows); the service checks
// both again. POST (not GET) so a long list of selected ids fits in the body. The CSV is sent with @Res() so the global
// { success, data } envelope is not applied to the file.
@ApiTags('Products - CSV Export')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('products/bulk-upload/export')
export class ProductExportController {
  constructor(private readonly exports: ProductExportService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.export', 'products.view')
  @Post()
  @HttpCode(200)
  async export(@Body() body: ExportRequest, @CurrentUser('id') actorId: string, @Res() res: Response) {
    const f = await this.exports.export(actorId, body ?? {});
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${f.fileName}"`,
      'Cache-Control': 'no-store',
      'X-Export-Products': String(f.products),
      'X-Export-Rows': String(f.rows),
      'Access-Control-Expose-Headers': 'Content-Disposition, X-Export-Products, X-Export-Rows',
    });
    res.send(f.csv);
  }
}
