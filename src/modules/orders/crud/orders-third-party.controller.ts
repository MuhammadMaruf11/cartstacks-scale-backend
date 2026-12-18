// PHASE 11EK NOTE: the admin UI no longer calls these per-kind routes; Create / Edit / the list go through POST|PATCH /orders/manage and
// GET /orders. They are kept for existing API clients. A channel change sent here follows platform rules R2/R3 like the unified edit.
import { Body, Controller, DefaultValuePipe, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequireAllPermissions, RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { UpdateOrderStatusDto } from '../dto/update-order-status.dto';
import { UpdatePaymentStatusDto } from '../dto/update-payment-status.dto';
import { CreateThirdPartyOrderDto, CreateThirdPartyOrdersBulkDto, UpdateThirdPartyOrderDto } from './dto/order-crud.dto';
import { OrderCrudService } from './order-crud.service';

// PHASE 11EB - THIRD-PARTY orders (placed on another platform; imported by file or recorded through this API).
// Every route only ever touches an order of that kind: a Bikubuy website order answers 404 with a pointer to
// /orders/website/:id. Third-party orders are stock-neutral: no inventory, coupon, payment record or e-mail is ever
// created by these routes. Registered BEFORE OrdersController so 'orders/third-party' is never captured by 'orders/:id'.
//   create (single / bulk)  orders.import      read  orders.view      edit  orders.update (+ orders.edit_pricing for money)
@ApiTags('Orders - Third party')
@ApiBearerAuth()
@Controller('orders/third-party')
export class OrdersThirdPartyController {
  constructor(private readonly crud: OrderCrudService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post()
  create(@Body() dto: CreateThirdPartyOrderDto, @CurrentUser('id') actorId: string) {
    return this.crud.createThirdParty(dto, actorId);
  }

  // Declared before ':id' routes (it is a literal path). 200 with a per-order result list, like the file importer.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.import')
  @Post('bulk')
  @HttpCode(200)
  createBulk(@Body() dto: CreateThirdPartyOrdersBulkDto, @CurrentUser('id') actorId: string) {
    return this.crud.createThirdPartyBulk(dto.orders, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.view')
  @Get()
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'sourceName', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'paymentStatus', required: false, type: String })
  list(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
    @Query('search') search?: string,
    @Query('sourceName') sourceName?: string,
    @Query('status') status?: string,
    @Query('paymentStatus') paymentStatus?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    return this.crud.list('THIRD_PARTY', { page, limit, search, sourceName, status, paymentStatus, dateFrom, dateTo, sortBy, sortOrder });
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.view')
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.crud.detail('THIRD_PARTY', id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.update')
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateThirdPartyOrderDto, @CurrentUser('id') actorId: string) {
    return this.crud.updateThirdParty(id, dto, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.process', 'orders.ship', 'orders.deliver', 'orders.cancel', 'orders.return', 'orders.refund', 'orders.update')
  @Patch(':id/status')
  updateStatus(@Param('id') id: string, @Body() dto: UpdateOrderStatusDto, @CurrentUser('id') actorId: string) {
    return this.crud.setStatus('THIRD_PARTY', id, dto.status, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.update', 'orders.deliver')
  @Patch(':id/payment-status')
  updatePaymentStatus(@Param('id') id: string, @Body() dto: UpdatePaymentStatusDto, @CurrentUser('id') actorId: string) {
    return this.crud.setPaymentStatus('THIRD_PARTY', id, dto.status, actorId);
  }
}
