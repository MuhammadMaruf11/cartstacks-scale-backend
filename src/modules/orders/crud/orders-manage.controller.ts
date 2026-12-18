import { Body, Controller, Param, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { ManageCreateOrderDto, ManageUpdateOrderDto } from './dto/order-manage.dto';
import { OrderManageService } from './order-manage.service';

// PHASE 11EK - the two write endpoints of the unified order screens (Create Order / Edit Order). One request shape for Website
// and third-party orders; the service routes each to the existing hardened workflow and enforces the platform rules.
//   create  needs orders.create (website) or orders.import (third-party) - checked per kind in the service
//   edit    needs orders.update (+ orders.edit_pricing for money, + orders.create to convert a third-party order to Website)
// Reads use the existing GET /orders and GET /orders/:id. Registered BEFORE OrdersController so 'orders/manage' is never read as ':id'.
@ApiTags('Orders - Manage')
@ApiBearerAuth()
@Controller('orders/manage')
export class OrdersManageController {
  constructor(private readonly manage: OrderManageService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.create', 'orders.import')
  @Post()
  create(@Body() dto: ManageCreateOrderDto, @CurrentUser('id') actorId: string) {
    return this.manage.create(dto, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.update')
  @Patch(':id')
  edit(@Param('id') id: string, @Body() dto: ManageUpdateOrderDto, @CurrentUser('id') actorId: string) {
    return this.manage.edit(id, dto, actorId);
  }
}
