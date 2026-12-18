import { Body, Controller, ForbiddenException, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { PrintService } from './print.service';
import { PrintDocumentsDto } from './dto/print.dto';
import { PermissionsService } from '../rbac/permissions.service';

// PHASE 12C-A - print endpoints. The global guards (JWT -> role tier -> permission) apply; every route needs orders.print.
// A print is a POST (it writes an audit row), so the browser fetches it with the Authorization header and opens the PDF
// from a blob: no token ever appears in a URL.
@ApiTags('Print')
@ApiBearerAuth()
@Controller('print')
export class PrintController {
  constructor(
    private readonly print: PrintService,
    private readonly permissions: PermissionsService,
  ) {}

  // 12C-A-F3: orders.print stays the gate for every document; INVOICE additionally needs invoices.print, and an order that has
  // no invoice yet is only printable by a caller who may also issue invoices (invoices.manage). Resolved per request.
  private async invoiceOptions(documentType: unknown, userId: string | undefined) {
    if (documentType !== 'INVOICE') return { canIssueInvoices: true };
    if (!userId || !(await this.permissions.userHasAnyPermission(userId, ['invoices.print']))) {
      throw new ForbiddenException('PERMISSION_DENIED: missing [invoices.print]');
    }
    return { canIssueInvoices: await this.permissions.userHasAnyPermission(userId, ['invoices.manage']) };
  }

  /** 12CB: the template / paper the caller picked (validated by the service; nothing here trusts it). */
  private templateOf(dto: PrintDocumentsDto) {
    return { templateId: dto.templateId, paper: dto.paper, customWidthMm: dto.customWidthMm, customHeightMm: dto.customHeightMm };
  }

  /** 12CB: every template and the papers it supports, for the template picker. */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.print')
  @Get('templates')
  templates() {
    return this.print.templates();
  }

  /**
   * 12CB: the same document as /print/documents, for checking it BEFORE printing. Writes nothing (no print log, no invoice
   * issued) and renders at most PREVIEW_MAX_ORDERS orders. Same permissions as printing that document.
   */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.print')
  @HttpCode(200)
  @Post('preview')
  async previewDocument(@Body() dto: PrintDocumentsDto, @CurrentUser('id') userId: string | undefined, @Res() res: Response) {
    const opts = { ...(await this.invoiceOptions(dto.documentType, userId)), template: this.templateOf(dto) };
    const result = await this.print.preview(dto.documentType, dto.orderIds, opts);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="preview-${result.filename}"`,
      'Content-Length': String(result.buffer.length),
      'Cache-Control': 'no-store',
      'X-Preview-Count': String(result.previewedCount),
      'X-Preview-Selected': String(result.selectedCount),
      'X-Preview-Skipped': String(result.skipped.length),
    });
    res.end(result.buffer);
  }

  /** Which of the selected orders can be printed as this document, and why the others cannot. Writes nothing. */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.print')
  @HttpCode(200)
  @Post('check')
  async check(@Body() dto: PrintDocumentsDto, @CurrentUser('id') userId: string | undefined) {
    return this.print.check(dto.documentType, dto.orderIds, await this.invoiceOptions(dto.documentType, userId));
  }

  /** The PDF for every printable selected order. Call /print/check first to learn which orders will be skipped and why. */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.print')
  @HttpCode(200)
  @Post('documents')
  async documents(@Body() dto: PrintDocumentsDto, @CurrentUser('id') userId: string | undefined, @Res() res: Response) {
    const opts = { ...(await this.invoiceOptions(dto.documentType, userId)), template: this.templateOf(dto) };
    const result = await this.print.print(dto.documentType, dto.orderIds, userId ?? null, opts);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${result.filename}"`,
      'Content-Length': String(result.buffer.length),
      'Cache-Control': 'no-store',
    });
    res.end(result.buffer);
  }

  /** Recent prints of one order (who, what, when). */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.print')
  @Get('history/:orderId')
  history(@Param('orderId') orderId: string, @Query('limit') limit?: string) {
    return this.print.historyForOrder(orderId, limit ? Number(limit) || 20 : 20);
  }
}
