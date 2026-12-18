import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { CustomersService } from './customers.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequireAllPermissions, RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { Role } from '@prisma/client';

// Read-only: this is intentionally not a full CRM. Customers manage their
// own profile via /users/me; admins can only view here (Part 17 scope).
//
// RBAC (Mini Phase 00C): the account-tier gate (@Roles) is unchanged; on top of it the existing granular keys apply -
// `customers.view` for the list and the profile, and BOTH `customers.view` AND `orders.view` for a customer's order history,
// because that endpoint exposes order data (same visibility as All Orders). No new permission key.
@ApiTags('Customers')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
@Controller('customers')
export class CustomersController {
  constructor(private readonly service: CustomersService) {}

  @Get()
  @RequirePermissions('customers.view')
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'sortBy', required: false, enum: ['createdAt', 'name', 'orderCount'] })
  @ApiQuery({ name: 'sortOrder', required: false, enum: ['asc', 'desc'] })
  @ApiQuery({ name: 'hasOrders', required: false, enum: ['true', 'false'] })
  findAll(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('hasOrders') hasOrders?: string,
  ) {
    return this.service.findAll({ page, limit, search, sortBy, sortOrder, hasOrders });
  }

  @Get(':id')
  @RequirePermissions('customers.view')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Get(':id/orders')
  @RequireAllPermissions('customers.view', 'orders.view')
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'paymentStatus', required: false, type: String })
  orders(
    @Param('id') id: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('status') status?: string,
    @Query('paymentStatus') paymentStatus?: string,
  ) {
    return this.service.orders(id, { page, limit, status, paymentStatus });
  }
}
