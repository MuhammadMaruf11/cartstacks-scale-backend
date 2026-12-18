import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { OrderCustomerHistoryService } from './customer-order-history.service';

// MINI PHASE 05 - Customer Order History, opened from "N Orders" in Customer Information on the Order Details page.
//
// Anchored on an ORDER (not on a phone number in the URL): the customer is resolved on the server from that order
// (registered account or canonical phone), so no phone number travels in a query string / access log and a caller cannot
// ask for "all orders of any phone" - they can only open the history of an order they are allowed to see.
//
// Authorization: the same two gates as GET /orders and GET /orders/:id - an admin-side account (Roles) AND the granular
// `orders.view` permission, enforced by the global guards. No new permission key. Hidden orders (soft-deleted / offloaded)
// are never listed or counted, exactly like All Orders. Declared as its own controller: 'orders/:id/customer-*' has two
// segments, so it cannot be captured by OrdersController's single-segment 'orders/:id'.
@ApiTags('Orders')
@ApiBearerAuth()
@Controller('orders')
export class OrderCustomerHistoryController {
  constructor(private readonly history: OrderCustomerHistoryService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.view')
  @Get(':id/customer-summary')
  summary(@Param('id') id: string) {
    return this.history.summary(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.view')
  @Get(':id/customer-orders')
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'paymentStatus', required: false, type: String })
  @ApiQuery({ name: 'dateFrom', required: false, type: String })
  @ApiQuery({ name: 'dateTo', required: false, type: String })
  @ApiQuery({ name: 'platform', required: false, type: String })
  @ApiQuery({ name: 'match', required: false, enum: ['account', 'phone'] })
  @ApiQuery({ name: 'sortBy', required: false, enum: ['createdAt', 'total', 'orderNumber', 'status'] })
  @ApiQuery({ name: 'sortOrder', required: false, enum: ['asc', 'desc'] })
  list(
    @Param('id') id: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('paymentStatus') paymentStatus?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('platform') platform?: string,
    @Query('match') match?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    return this.history.history(id, { page, limit, search, status, paymentStatus, dateFrom, dateTo, platform, match, sortBy, sortOrder });
  }
}
