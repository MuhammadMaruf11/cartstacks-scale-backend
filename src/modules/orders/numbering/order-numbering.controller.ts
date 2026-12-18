import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { OrderNumberingService } from './order-numbering.service';
import { UpdateOrderNumberingDto } from './dto/update-order-numbering.dto';

@ApiTags('Order numbering')
@ApiBearerAuth()
@Controller('order-numbering')
export class OrderNumberingController {
  constructor(private readonly numbering: OrderNumberingService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('stores.view')
  @Get()
  overview() {
    return this.numbering.overview();
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('stores.update')
  @Patch('shops/:storeId')
  update(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Body() dto: UpdateOrderNumberingDto,
    @CurrentUser('id') adminId: string,
  ) {
    return this.numbering.updateShop(storeId, dto, adminId ?? null);
  }

  // Used by the manual-order screen.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.create')
  @Get('suggest')
  suggest(@Query('storeId') storeId?: string) {
    return this.numbering.suggest(storeId || null);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.create')
  @Get('check')
  check(@Query('value') value = '') {
    return this.numbering.checkManual(value);
  }
}
