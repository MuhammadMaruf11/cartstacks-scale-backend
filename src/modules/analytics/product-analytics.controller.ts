import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { ProductAnalyticsService } from './product-analytics.service';

// ADMIN. Every route needs product_analytics.view (enforced server-side by the global PermissionsGuard); the Roles line is
// only the "is this a back-office token at all" gate shared by every admin controller. Aggregated counts only: no customer
// data is selected anywhere behind these routes. Route order matters: the fixed path ('summary') precedes ':productId'.
@ApiTags('Product analytics')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('analytics/products')
export class ProductAnalyticsController {
  constructor(private readonly service: ProductAnalyticsService) {}

  // GET /analytics/products/summary?productIds=a,b,c&from=2026-11-01&to=2026-11-30
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('product_analytics.view')
  @Get('summary')
  summary(@Query() q: { productIds?: string; from?: string; to?: string }) {
    return this.service.summary(q);
  }

  // GET /analytics/products/:productId?from=&to=   (totals + per-variation breakdown)
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('product_analytics.view')
  @Get(':productId')
  detail(@Param('productId') productId: string, @Query() q: { from?: string; to?: string }) {
    return this.service.detail(productId, q);
  }
}
