import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { InvoiceSendService } from './invoice-send.service';
import { InvoiceSendDto } from './dto/invoice-send.dto';
import type { SendRequest } from './invoice-send.core';

/**
 * 12CE - bulk invoice sending for BOTH pages (All Orders: source ORDERS, Invoice Management: source INVOICES).
 * The coarse gate here is invoices.send; the full set (orders.view / invoices.view for the source, invoices.manage to issue a
 * missing invoice) is derived from the request and enforced in the core, so it holds for every caller of the service.
 * The path is its own prefix ('invoice-send') so it can never be read as 'invoices/:id'.
 * Delivery status of an invoice (list badges) needs only invoices.view: it shows a masked address and a status, never the invoice.
 */
@ApiTags('Invoice send')
@ApiBearerAuth()
@Controller('invoice-send')
export class InvoiceSendController {
  constructor(private readonly sender: InvoiceSendService) {}

  /** Is email delivery configured on the server? (no network, no secrets) */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('invoices.send')
  @Get('status')
  status() {
    return this.sender.channel();
  }

  /** Dry run: how many records can be sent, which cannot (and why), what was already sent. Writes and sends nothing. */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('invoices.send')
  @HttpCode(200)
  @Post('check')
  check(@Body() dto: InvoiceSendDto, @CurrentUser('id') userId: string | undefined) {
    return this.sender.check(dto as unknown as SendRequest, userId ?? null);
  }

  /** The send: per-record results (SENT / FAILED / UNKNOWN / ALREADY_SENT / IN_PROGRESS / SKIPPED / NOT_ATTEMPTED). `intent: RETRY` retries failed ones. */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('invoices.send')
  @HttpCode(200)
  @Post('send')
  send(@Body() dto: InvoiceSendDto, @CurrentUser('id') userId: string | undefined) {
    return this.sender.send(dto as unknown as SendRequest, userId ?? null);
  }

  /** The newest delivery per invoice for ?invoiceIds=a,b,c (list badges). */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('invoices.view')
  @Get('deliveries')
  deliveries(@Query('invoiceIds') invoiceIds?: string) {
    if (typeof invoiceIds !== 'string') throw new BadRequestException('invoiceIds is required');
    return this.sender.deliveriesFor(invoiceIds.split(',').slice(0, 201));
  }

  /** The recorded deliveries of one batch (masked). */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('invoices.send')
  @Get('batches/:batchId')
  batch(@Param('batchId') batchId: string) {
    return this.sender.batch(batchId);
  }

  /** CSV of the recorded deliveries of one batch: status, error, attempts, who. Addresses are masked. */
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('invoices.send')
  @Get('batches/:batchId/report')
  async report(@Param('batchId') batchId: string, @Res() res: Response) {
    const r = await this.sender.batchReport(batchId);
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${r.filename}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(r.csv);
  }
}
