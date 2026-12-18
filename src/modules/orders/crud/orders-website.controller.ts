// PHASE 11EK NOTE: the admin UI no longer calls these per-kind routes; Create / Edit / the list go through POST|PATCH /orders/manage and
// GET /orders. They are kept, unchanged in behaviour (except platform rule R1 in updateWebsite), so existing API clients keep working.
import { Body, Controller, DefaultValuePipe, Get, Headers, Param, ParseIntPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { AdminCreateOrderDto } from '../dto/admin-create-order.dto';
import { UpdateOrderItemsDto } from '../dto/update-order-items.dto';
import { UpdateOrderStatusDto } from '../dto/update-order-status.dto';
import { UpdatePaymentStatusDto } from '../dto/update-payment-status.dto';
import { UpdateWebsiteOrderDto } from './dto/order-crud.dto';
import { OrderCrudService } from './order-crud.service';

// PHASE 11EB - Bikubuy WEBSITE orders (storefront checkout + staff-entered manual orders). Every route here only ever
// touches an order of that kind: a third-party order id answers 404 with a pointer to /orders/third-party/:id.
// Registered BEFORE OrdersController in OrdersModule so 'orders/website' is never captured by 'orders/:id'.
// Authorization: the legacy account-tier gate (Roles) AND the granular 11EA permission of each route. The storefront
// checkout (POST /orders) and every existing /orders/:id route are unchanged.
@ApiTags('Orders - Website')
@ApiBearerAuth()
@Controller('orders/website')
export class OrdersWebsiteController {
  constructor(private readonly crud: OrderCrudService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.create')
  @Post()
  create(@Body() dto: AdminCreateOrderDto, @CurrentUser('id') actorId: string) {
    return this.crud.createWebsite(dto, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.view')
  @Get()
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'paymentStatus', required: false, type: String })
  @ApiQuery({ name: 'dateFrom', required: false, type: String })
  @ApiQuery({ name: 'dateTo', required: false, type: String })
  list(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('paymentStatus') paymentStatus?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    return this.crud.list('WEBSITE', { page, limit, search, status, paymentStatus, dateFrom, dateTo, sortBy, sortOrder });
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.view')
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.crud.detail('WEBSITE', id);
  }

  // Customer / address details (and the structured address copy). Items, prices, status and payment have their own routes.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.update')
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateWebsiteOrderDto, @CurrentUser('id') actorId: string) {
    return this.crud.updateWebsite(id, dto, actorId);
  }

  // Items / quantities / pricing of a PENDING order. Price, discount and delivery overrides additionally need
  // orders.edit_pricing (enforced in OrdersService.updateItems).
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.update')
  @Patch(':id/items')
  updateItems(
    @Param('id') id: string,
    @Body() dto: UpdateOrderItemsDto,
    @CurrentUser('id') actorId: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.crud.updateWebsiteItems(id, dto, actorId, idempotencyKey);
  }

  // The permission for the TARGET status (cancel / ship / deliver / return / refund / process) is enforced in
  // OrdersService.updateStatus; here the caller just needs to be able to move orders at all (same list as /orders/:id/status).
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.process', 'orders.ship', 'orders.deliver', 'orders.cancel', 'orders.return', 'orders.refund', 'orders.update')
  @Patch(':id/status')
  updateStatus(@Param('id') id: string, @Body() dto: UpdateOrderStatusDto, @CurrentUser('id') actorId: string) {
    return this.crud.setStatus('WEBSITE', id, dto.status, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.update', 'orders.deliver')
  @Patch(':id/payment-status')
  updatePaymentStatus(@Param('id') id: string, @Body() dto: UpdatePaymentStatusDto, @CurrentUser('id') actorId: string) {
    return this.crud.setPaymentStatus('WEBSITE', id, dto.status, actorId);
  }
}
