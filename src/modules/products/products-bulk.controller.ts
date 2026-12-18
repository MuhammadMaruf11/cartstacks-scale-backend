import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ProductsBulkService } from './products-bulk.service';
import { BulkProductCategoryDto, BulkProductDeleteDto, BulkProductFlagsDto } from './dto/bulk-products.dto';

@ApiTags('Products - Bulk')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('products/bulk')
export class ProductsBulkController {
  constructor(private readonly bulk: ProductsBulkService) {}

  // Coarse gate = the same OR-set as PATCH /products/:id/flags; the service then
  // enforces the exact permission for each field present in the request.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.publish', 'products.manage_flags', 'products.manage_best_selling')
  @HttpCode(200)
  @Post('flags')
  updateFlags(@Body() dto: BulkProductFlagsDto, @CurrentUser('id') actorId: string) {
    return this.bulk.updateFlags(dto, actorId);
  }

  // Same permission as editing a product (PATCH /products/:id).
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.update')
  @HttpCode(200)
  @Post('category')
  assignCategory(@Body() dto: BulkProductCategoryDto, @CurrentUser('id') actorId: string) {
    return this.bulk.assignCategory(dto, actorId);
  }

  // Same gate as DELETE /products/:id (admin tier + products.delete). Products that have
  // order or purchase history are refused per item, exactly like the single delete.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('products.delete')
  @HttpCode(200)
  @Post('delete')
  deleteMany(@Body() dto: BulkProductDeleteDto, @CurrentUser('id') actorId: string) {
    return this.bulk.deleteMany(dto, actorId);
  }
}
