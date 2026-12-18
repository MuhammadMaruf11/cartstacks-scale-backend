import {
  Controller, Get, Post, Body, Patch, Param, Delete, Query,
  DefaultValuePipe, ParseIntPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { FlashSaleService } from './flash-sale.service';
import { CreateFlashSaleDto } from './dto/create-flash-sale.dto';
import { UpdateFlashSaleDto } from './dto/update-flash-sale.dto';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '@prisma/client';

@ApiTags('Flash Sale')
@Controller('flash-sale')
export class FlashSaleController {
  constructor(private readonly service: FlashSaleService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Post()
  create(@Body() dto: CreateFlashSaleDto) {
    return this.service.create(dto);
  }

  // PROTECT FLASH SALE FULL/ADMIN ENDPOINTS (final polish pass, item 6) —
  // this returned the full flash-sale record (all products, minSpend,
  // internal rules, etc.) and was @Public(), so anyone unauthenticated
  // could list/read every flash sale directly. Traced every frontend
  // caller first: only useFlashSales()/useFlashSaleDetail() (see
  // useFlashSale.ts) call this, and both are only ever used from
  // src/app/admin/... (FlashSaleTable.tsx, the admin flash-sale detail
  // page), always through the authenticated admin clientApi — the
  // storefront uses the separate GET /flash-sale/active and
  // /flash-sale/active/products routes below instead, which remain
  // @Public() and untouched. Matches the same @Roles pattern this
  // controller's own create/update/remove routes already use.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Get()
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  findAll(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit?: number,
  ) {
    return this.service.findAll({ page, limit });
  }

  // Declared before ':id' so 'active' isn't swallowed by that param route.
  @Public()
  @Get('active')
  findActive() {
    return this.service.findActive();
  }

  // Powers both the homepage slider and the "All Products" flash-sale
  // listing page — see FlashSaleService.findActiveProducts.
  @Public()
  @Get('active/products')
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  findActiveProducts(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(6), ParseIntPipe) limit?: number,
  ) {
    return this.service.findActiveProducts({ page, limit });
  }

  // Same reasoning as findAll() above — full record, admin-panel-only
  // consumer (useFlashSaleDetail(), used to populate the edit form). The
  // storefront's product/flash-sale display pages use findActive()/
  // findActiveProducts() above instead, which are unaffected.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateFlashSaleDto) {
    return this.service.update(id, dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }
}
