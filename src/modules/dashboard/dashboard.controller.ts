import {
  Controller,
  Get,
  Query,
  DefaultValuePipe,
  ParseIntPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { DashboardService } from './dashboard.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '@prisma/client';

@ApiTags('Dashboard')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboardService: DashboardService) {}

  @Get('overview')
  getOverview() {
    return this.dashboardService.getOverview();
  }

  @Get('recent-orders')
  @ApiQuery({ name: 'limit', required: false, type: Number })
  getRecentOrders(
    @Query('limit', new DefaultValuePipe(10), ParseIntPipe) limit?: number,
  ) {
    return this.dashboardService.getRecentOrders(limit);
  }

  @Get('low-stock')
  @ApiQuery({ name: 'limit', required: false, type: Number })
  getLowStockProducts(
    @Query('limit', new DefaultValuePipe(10), ParseIntPipe) limit?: number,
  ) {
    return this.dashboardService.getLowStockProducts(limit);
  }

  @Get('order-stats')
  getOrderStatusBreakdown() {
    return this.dashboardService.getOrderStatusBreakdown();
  }

  @Get('revenue-trend')
  @ApiQuery({ name: 'days', required: false, type: Number })
  getRevenueTrend(
    @Query('days', new DefaultValuePipe(30), ParseIntPipe) days?: number,
  ) {
    return this.dashboardService.getRevenueTrend(days);
  }

  @Get('visitor-analytics')
  getVisitorAnalytics() {
    return this.dashboardService.getVisitorAnalytics();
  }

  @Get('top-viewed-products')
  @ApiQuery({ name: 'limit', required: false, type: Number })
  getTopViewedProducts(
    @Query('limit', new DefaultValuePipe(5), ParseIntPipe) limit?: number,
  ) {
    return this.dashboardService.getTopViewedProducts(limit);
  }

  @Get('top-selling-products')
  @ApiQuery({ name: 'limit', required: false, type: Number })
  getTopSellingProducts(
    @Query('limit', new DefaultValuePipe(5), ParseIntPipe) limit?: number,
  ) {
    return this.dashboardService.getTopSellingProducts(limit);
  }
}
