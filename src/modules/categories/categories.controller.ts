/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Put,
  Query,
  DefaultValuePipe,
  ParseBoolPipe,
  ParseIntPipe,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiBearerAuth, ApiQuery, ApiConsumes } from '@nestjs/swagger';
import { CategoriesService } from './categories.service';
import { CreateCategoryDto } from './dto/create-categories.dto';
import { UpdateCategoryDto } from './dto/update-categories.dto';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '@prisma/client';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { StoresService } from '../stores/stores.service';
import { SetEntityStoresDto } from '../stores/dto/store-relations.dto';

@ApiTags('Categories')
@Controller('categories')
export class CategoriesController {
  constructor(
    private readonly categoriesService: CategoriesService,
    private readonly storesService: StoresService,
  ) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @ApiConsumes('multipart/form-data', 'application/json')
  @Post()
  @UseInterceptors(FileInterceptor('image', { limits: { fileSize: 5 * 1024 * 1024 } }) /* P6: was unlimited */)
  create(
    @Body() dto: CreateCategoryDto,
    @UploadedFile() image?: any,
  ) {
    return this.categoriesService.create(dto, image);
  }

  @Public()
  @Get()
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'parentId', required: false, type: String })
  @ApiQuery({ name: 'rootOnly', required: false, type: Boolean })
  findAll(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit?: number,
    @Query('search') search?: string,
    @Query('parentId') parentId?: string,
    @Query('rootOnly', new DefaultValuePipe(false), ParseBoolPipe)
    rootOnly?: boolean,
  ) {
    return this.categoriesService.findAll({
      page,
      limit,
      search,
      parentId,
      rootOnly,
    });
  }

  @Public()
  @Get('menu')
  findMenu() {
    return this.categoriesService.findMenu();
  }

  @Public()
  @Get('tree')
  findTree() {
    return this.categoriesService.findTree();
  }

  // UNLIMITED TREE (Prompt 3.3) — the whole hierarchy for the admin screens:
  // every category (also inactive) at any depth, with product counts. The
  // single source for category management, parent pickers and the product form.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiBearerAuth()
  @Get('admin/tree')
  findAdminTree() {
    return this.categoriesService.findAdminTree();
  }

  @Public()
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.categoriesService.findOne(id);
  }

  // SHOP ECOSYSTEM (Prompt 3.2) — shops this category is available in. A
  // category linked to a shop also covers all its sub/child categories there.
  // Admin-only (inactive shops are included).
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiBearerAuth()
  @RequirePermissions('stores.view')
  @Get(':id/stores')
  getStores(@Param('id') id: string) {
    return this.storesService.storesForCategory(id);
  }

  // Assign / unassign the SAME category record to shops (never duplicated).
  // Refused (409) while products in a shop still depend on the link.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @RequirePermissions('stores.update')
  @Put(':id/stores')
  setStores(@Param('id') id: string, @Body() dto: SetEntityStoresDto) {
    return this.storesService.setStoresForCategory(id, dto.storeIds);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @ApiConsumes('multipart/form-data', 'application/json')
  @Patch(':id')
  @UseInterceptors(FileInterceptor('image', { limits: { fileSize: 5 * 1024 * 1024 } }) /* P6: was unlimited */)
  update(
    @Param('id') id: string,
    @Body() dto: UpdateCategoryDto,
    @UploadedFile() image?: any,
  ) {
    return this.categoriesService.update(id, dto, image);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.categoriesService.remove(id);
  }
}
