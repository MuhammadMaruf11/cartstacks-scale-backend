import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { InvoicesService } from './invoices.service';
import { CreateInvoiceDto } from './dto/create-invoices.dto';
import { EligibleOrdersQueryDto, InvoiceListQueryDto } from './dto/invoice-list-query.dto';
import { GenerateInvoicesDto } from './dto/generate-invoices.dto';
import { UpdateInvoiceDto } from './dto/update-invoices.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';

@ApiTags('Invoices')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
@Controller('invoices')
export class InvoicesController {
  constructor(private readonly service: InvoicesService) {}

  // 12C-A-F3: every admin route now needs a dedicated invoices.* key (view / manage / export / delete; bulk invoice print is
  // gated in PrintController by invoices.print). They replace orders.view / orders.update / orders.cancel here; the migration
  // grants each new key to the roles that held the old one, so nobody loses access they had.
  @RequirePermissions('invoices.manage')
  @Post()
  create(@Body() dto: CreateInvoiceDto, @CurrentUser('id') actorId?: string) {
    return this.service.create(dto, actorId ?? null);
  }

  // 12C-A-F1: server-side search / filters / sorting / pagination (see invoice-query.util.ts).
  @RequirePermissions('invoices.view')
  @Get()
  findAll(@Query() query: InvoiceListQueryDto) {
    return this.service.findAll(query);
  }

  // 12C-A-F1: orders that can be invoiced now (picker for "Generate invoices"). Declared BEFORE ':id' so the literal
  // path is never read as an invoice id.
  @RequirePermissions('invoices.view')
  @Get('eligible-orders')
  findEligibleOrders(@Query() query: EligibleOrdersQueryDto) {
    return this.service.findEligibleOrders(query);
  }

  // 12C-A-F1: issue invoices for the selected orders. Same permission as POST /invoices (invoices.manage). Declared BEFORE
  // ':id' routes.
  @RequirePermissions('invoices.manage')
  @Post('generate')
  generate(@Body() dto: GenerateInvoicesDto, @CurrentUser('id') actorId?: string) {
    return this.service.generateForOrders(dto.orderIds, actorId ?? null);
  }

  // Customer-scoped: overrides the class-level admin/staff Roles with
  // CUSTOMER for this one route. Ownership is verified in the service
  // (findMyInvoiceByOrder), so a customer can never reach another
  // customer's invoice by guessing an orderId.
  @Roles(Role.CUSTOMER)
  @Get('my/:orderId')
  findMyInvoice(
    @CurrentUser('id') customerId: string,
    @Param('orderId') orderId: string,
  ) {
    return this.service.findMyInvoiceByOrder(customerId, orderId);
  }

  @Roles(Role.CUSTOMER)
  @Get('my/:orderId/pdf')
  async downloadMyInvoicePdf(
    @CurrentUser('id') customerId: string,
    @Param('orderId') orderId: string,
    @Res() res: Response,
  ) {
    const invoice = await this.service.findMyInvoiceByOrder(
      customerId,
      orderId,
    );
    const buffer = await this.service.getMyPdfBuffer(customerId, orderId);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${invoice.invoiceNumber}.pdf"`,
    });
    res.send(buffer);
  }

  // Issues a short-lived token for InvoiceDownloadController's public
  // `/invoices/download/:token` route — see InvoicesService for why this
  // exists (IDM/download-manager compatibility). Same authorization as
  // downloadMyInvoicePdf above (ownership + COMPLETED check happen inside
  // createMyDownloadToken), just returns a token instead of the file
  // itself.
  @Roles(Role.CUSTOMER)
  @Get('my/:orderId/pdf-token')
  createMyPdfToken(
    @CurrentUser('id') customerId: string,
    @Param('orderId') orderId: string,
  ) {
    return this.service.createMyDownloadToken(customerId, orderId);
  }

  // 12C-A-F1: the record plus `view` (the InvoiceView the PDF is drawn from) for the admin preview.
  @RequirePermissions('invoices.view')
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOneWithView(id);
  }

  // Admin/staff download — reuses the same renderer as the customer route.
  @RequirePermissions('invoices.export')
  @Get(':id/pdf')
  async downloadPdf(@Param('id') id: string, @CurrentUser('id') actorId: string | undefined, @Res() res: Response) {
    // exportPdf() loads the invoice once, renders it, and records the export in the audit log.
    const { invoice, buffer } = await this.service.exportPdf(id, actorId ?? null);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${invoice.invoiceNumber}.pdf"`,
    });
    res.send(buffer);
  }

  // Same idea as createMyPdfToken above, for the admin/staff download.
  @RequirePermissions('invoices.export')
  @Get(':id/pdf-token')
  createPdfToken(@Param('id') id: string, @CurrentUser('id') actorId?: string) {
    return this.service.createDownloadToken(id, actorId ?? null);
  }

  @RequirePermissions('invoices.manage')
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateInvoiceDto, @CurrentUser('id') actorId?: string) {
    return this.service.update(id, dto, actorId ?? null);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('invoices.delete')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser('id') actorId?: string) {
    return this.service.remove(id, actorId ?? null);
  }
}
