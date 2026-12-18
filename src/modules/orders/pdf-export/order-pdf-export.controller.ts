import { Body, Controller, Get, HttpCode, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { OrderPdfExportService } from './order-pdf-export.service';
import { OrderPdfExportDto } from './dto/order-pdf-export.dto';
import type { PdfExportRequest } from './order-pdf-export.core';

/**
 * 12CD - All Orders PDF export. SEPARATE from invoice generation: no invoice is issued, no print log is written.
 * The coarse gate here is orders.export; the service re-checks orders.view + orders.export, and orders.export_internal for any internal
 * column, from the request itself, so it holds for every caller of the service and not only for this controller.
 * The path is its own prefix ('orders-pdf-export') so it can never be read as 'orders/:id'.
 * Downloads are POSTs fetched with the Authorization header and opened from a blob: no token ever appears in a URL.
 */
@ApiTags('Order PDF export')
@ApiBearerAuth()
@Controller('orders-pdf-export')
export class OrderPdfExportController {
  constructor(private readonly exporter: OrderPdfExportService) {}

  /** Layouts, selectable columns, papers and limits (internal columns are listed only for a caller who may export them). */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.export')
  @Get('options')
  options(@CurrentUser('id') userId: string | undefined) {
    return this.exporter.options(userId ?? null);
  }

  /** Dry run: how many orders the selection holds, how many can be exported, which cannot (with the reason). Writes nothing. */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.export')
  @HttpCode(200)
  @Post('check')
  check(@Body() dto: OrderPdfExportDto, @CurrentUser('id') userId: string | undefined) {
    return this.exporter.check(dto as unknown as PdfExportRequest, userId ?? null);
  }

  /** The PDF: attachment, or inline when intent is PRINT. */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.export')
  @HttpCode(200)
  @Post('download')
  async download(@Body() dto: OrderPdfExportDto, @CurrentUser('id') userId: string | undefined, @Res() res: Response) {
    const r = await this.exporter.export(dto as unknown as PdfExportRequest, userId ?? null);
    this.send(res, r);
  }

  /** The same renderer on the first few orders only, always inline; audited as a preview. */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.export')
  @HttpCode(200)
  @Post('preview')
  async preview(@Body() dto: OrderPdfExportDto, @CurrentUser('id') userId: string | undefined, @Res() res: Response) {
    const r = await this.exporter.export(dto as unknown as PdfExportRequest, userId ?? null, { preview: true });
    this.send(res, r);
  }

  private send(res: Response, r: Awaited<ReturnType<OrderPdfExportService['export']>>) {
    res.set({
      'Content-Type': r.contentType,
      'Content-Disposition': `${r.inline ? 'inline' : 'attachment'}; filename="${r.filename}"`,
      'Content-Length': String(r.buffer.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      // the three X-Export-* headers the CORS config already exposes
      'X-Export-Requested': String(r.summary.requested),
      'X-Export-Included': String(r.summary.included),
      'X-Export-Skipped': String(r.summary.skipped),
    });
    res.end(r.buffer);
  }
}
