import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from '../../common/decorators/roles.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { BrandsService } from './brands.service';
import { StoresService } from '../stores/stores.service';
import { SetEntityStoresDto } from '../stores/dto/store-relations.dto';
import { CreateBrandDto, QueryBrandsDto, QueryPublicBrandsDto } from './dto/create-brand.dto';
import { UpdateBrandDto } from './dto/update-brand.dto';

@ApiTags('Brands')
@ApiBearerAuth()
@Controller('brands')
export class BrandsController {
  constructor(
    private readonly brandsService: BrandsService,
    private readonly storesService: StoresService,
  ) {}

  // Public, active-only — the storefront's product filters need a brand
  // list without an admin session. Registered before the admin list below
  // is irrelevant here (no path collision, both are GET / with query
  // params), but kept as a clearly separate, narrower route for the same
  // reasoning as products.controller.ts's /public split.
  @Public()
  @Get('public')
  findAllPublic(@Query() query: QueryPublicBrandsDto) {
    return this.brandsService.findPublicList(query);
  }

  // SHOP ECOSYSTEM: a brand's public page — only for active brands carried by
  // an active shop (404 otherwise).
  @Public()
  @Get('public/:slug')
  findPublicBySlug(@Param('slug') slug: string) {
    return this.brandsService.findPublicBySlug(slug);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('brands.create')
  @Post()
  create(@Body() dto: CreateBrandDto) {
    return this.brandsService.create(dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('brands.view')
  @Get()
  findAll(@Query() query: QueryBrandsDto) {
    return this.brandsService.findAll(query);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('brands.view')
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.brandsService.findOne(id);
  }

  // Shops carrying this brand (with product counts) — admin brand detail.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('brands.view')
  @Get(':id/stores')
  getStores(@Param('id') id: string) {
    return this.storesService.storesForBrand(id);
  }

  // Assign / unassign the brand to shops (the SAME brand record is linked —
  // never duplicated). Changing a shop's catalog needs stores.update.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('stores.update')
  @Put(':id/stores')
  setStores(@Param('id') id: string, @Body() dto: SetEntityStoresDto) {
    return this.storesService.setStoresForBrand(id, dto.storeIds);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('brands.update')
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateBrandDto) {
    return this.brandsService.update(id, dto);
  }

  // DEACTIVATES (never hard-deletes — see BrandsService). No brands.delete
  // permission key exists in the catalog, so this reuses brands.update.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('brands.update')
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.brandsService.remove(id);
  }
}
