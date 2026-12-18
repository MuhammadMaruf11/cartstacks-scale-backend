import { Body, Controller, Get, HttpCode, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { InvoiceExportService } from './invoice-export.service';
import { InvoiceExportDto } from './dto/invoice-export.dto';
import type { ExportRequest } from './invoice-export.core';

/**
 * 12CC - invoice export for BOTH pages (All Orders: source ORDERS, Invoice Management: source INVOICES).
 * The coarse gate here is invoices.export; the full permission set (orders.view / invoices.view / invoices.print / orders.print,
 * invoices.manage to issue a missing invoice) is derived from the request and enforced in the service, so it holds for every caller
 * of the service and not only for this controller.
 * The path is its own prefix ('invoice-export') so it can never be read as 'invoices/:id'.
 * Downloads are POSTs fetched with the Authorization header and opened from a blob: no token ever appears in a URL.
 */
@ApiTags('Invoice export')
@ApiBearerAuth()
@Controller('invoice-export')
export class InvoiceExportController {
  constructor(private readonly exporter: InvoiceExportService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('invoices.export')
  @Get('templates')
  templates() {
    return this.exporter.templates();
  }

  /** Dry run: how many records the selection holds, how many can be exported, and which cannot (with the reason). Writes nothing. */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('invoices.export')
  @HttpCode(200)
  @Post('check')
  check(@Body() dto: InvoiceExportDto, @CurrentUser('id') userId: string | undefined) {
    return this.exporter.check(dto as unknown as ExportRequest, userId ?? null);
  }

  /** The export itself: format COMBINED_PDF (one PDF), SEPARATE_ZIP (one PDF per invoice) or PRINT (one PDF, opened inline for printing). */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('invoices.export')
  @HttpCode(200)
  @Post('download')
  async download(@Body() dto: InvoiceExportDto, @CurrentUser('id') userId: string | undefined, @Res() res: Response) {
    const r = await this.exporter.export(dto as unknown as ExportRequest, userId ?? null);
    this.send(res, r);
  }

  /** Layout check before exporting: same renderer, but nothing is issued, logged or audited; at most 10 invoices; always inline PDF. */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('invoices.export')
  @HttpCode(200)
  @Post('preview')
  async preview(@Body() dto: InvoiceExportDto, @CurrentUser('id') userId: string | undefined, @Res() res: Response) {
    const r = await this.exporter.export(dto as unknown as ExportRequest, userId ?? null, { preview: true });
    this.send(res, r);
  }

  private send(res: Response, r: Awaited<ReturnType<InvoiceExportService['export']>>) {
    res.set({
      'Content-Type': r.contentType,
      'Content-Disposition': `${r.inline ? 'inline' : 'attachment'}; filename="${r.filename}"`,
      'Content-Length': String(r.buffer.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Export-Requested': String(r.summary.requested),
      'X-Export-Included': String(r.summary.included),
      'X-Export-Issued': String(r.summary.issuedNow),
      'X-Export-Skipped': String(r.summary.skipped),
      'X-Export-Replay': r.replay ? '1' : '0',
    });
    res.end(r.buffer);
  }
}
