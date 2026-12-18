import { Controller, Get, Query } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { ReportsService } from './reports.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '@prisma/client';

@ApiTags('Reports')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@Controller('reports')
export class ReportsController {
  constructor(private readonly reportsService: ReportsService) {}

  private parseRange(from?: string, to?: string) {
    return {
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
    };
  }

  @Get('sales')
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  sales(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reportsService.getSalesReport(this.parseRange(from, to));
  }

  @Get('orders')
  orders() {
    return this.reportsService.getOrderReport();
  }

  @Get('products')
  products() {
    return this.reportsService.getProductReport();
  }

  @Get('inventory')
  inventory() {
    return this.reportsService.getInventoryReport();
  }

  @Get('customers')
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  customers(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reportsService.getCustomerReport(this.parseRange(from, to));
  }

  @Get('purchases')
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  purchases(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reportsService.getPurchaseReport(this.parseRange(from, to));
  }
}
