/* eslint-disable prettier/prettier */
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from '../../common/decorators/roles.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { StoresService } from './stores.service';
import { CreateStoreDto } from './dto/create-store.dto';
import { UpdateStoreDto } from './dto/update-store.dto';
import {
  QueryStoreProductsDto,
  QueryStoresDto,
  SetStoreBrandsDto,
  SetStoreCategoriesDto,
  StoreCatalogOptionsDto,
  StoreProductsDto,
} from './dto/store-relations.dto';

// Store == Shop / Branch / Business Outlet — see stores.service.ts's module
// comment. Route path stays `/stores` to match the permission catalog's
// `stores.*` keys; UI-facing labels say "Shop". Managing a Shop's products /
// categories / brands reuses `stores.update` (no new permission keys).
@ApiTags('Stores')
@ApiBearerAuth()
@Controller('stores')
export class StoresController {
  constructor(private readonly storesService: StoresService) {}

  // ------------------------------------------------------------ public ----
  // Declared BEFORE ':id' so "public" is never parsed as an id.
  @Public()
  @Get('public')
  findAllPublic(@Query() query: QueryStoresDto) {
    return this.storesService.findPublicList({
      page: query.page,
      limit: query.limit,
      search: query.search,
    });
  }

  @Public()
  @Get('public/:slug')
  findPublicBySlug(@Param('slug') slug: string) {
    return this.storesService.findPublicBySlug(slug);
  }

  // ------------------------------------------------------------- admin ----
  // Categories/brands a product may use when assigned to ALL given shops
  // (drives the product form's pickers; the backend re-validates on save).
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('stores.view', 'products.create', 'products.update')
  @Get('catalog-options')
  catalogOptions(@Query() query: StoreCatalogOptionsDto) {
    return this.storesService.catalogOptions(query.storeIds);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('stores.create')
  @Post()
  create(@Body() dto: CreateStoreDto) {
    return this.storesService.create(dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('stores.view')
  @Get()
  findAll(@Query() query: QueryStoresDto) {
    return this.storesService.findAll(query);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('stores.view')
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.storesService.findOne(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('stores.update')
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateStoreDto) {
    return this.storesService.update(id, dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('stores.update')
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.storesService.remove(id);
  }

  // ---- Shop ↔ Category / Brand (replace-set semantics) ----------------------
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('stores.update')
  @Put(':id/categories')
  setCategories(@Param('id') id: string, @Body() dto: SetStoreCategoriesDto) {
    return this.storesService.setCategories(id, dto.categoryIds);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('stores.update')
  @Put(':id/brands')
  setBrands(@Param('id') id: string, @Body() dto: SetStoreBrandsDto) {
    return this.storesService.setBrands(id, dto.brandIds);
  }

  // ---- Shop products ----------------------------------------------------------
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('stores.view')
  @Get(':id/products')
  listProducts(@Param('id') id: string, @Query() query: QueryStoreProductsDto) {
    return this.storesService.listProducts(id, query);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('stores.update')
  @Post(':id/products')
  addProducts(@Param('id') id: string, @Body() dto: StoreProductsDto) {
    return this.storesService.addProducts(id, dto.productIds, dto.autoAssociate ?? false);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('stores.update')
  @Post(':id/products/remove')
  removeProducts(@Param('id') id: string, @Body() dto: StoreProductsDto) {
    return this.storesService.removeProducts(id, dto.productIds);
  }
}
