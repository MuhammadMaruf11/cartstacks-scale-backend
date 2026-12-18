import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { AttributesService } from './attributes.service';
import { CreateAttributeDto } from './dto/create-attributes.dto';
import { UpdateAttributeDto } from './dto/update-attributes.dto';
import {
  CatalogAttributesDto,
  QueryAttributesDto,
} from './dto/query-attributes.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';

// DYNAMIC ATTRIBUTE ENGINE. These endpoints were previously @Public() reads —
// attribute definitions are admin product-configuration data (the storefront
// receives the slice it needs inside the public product payload), so every
// route is now authenticated. Attribute management is part of product
// configuration, so it reuses the existing products.* permission keys rather
// than introducing new RBAC keys (RBAC management UI is planned separately).
@ApiTags('Attributes')
@ApiBearerAuth()
@Controller('attributes')
export class AttributesController {
  constructor(private readonly service: AttributesService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('products.create', 'products.update')
  @Post()
  create(@Body() dto: CreateAttributeDto) {
    return this.service.create(dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.view', 'products.create', 'products.update')
  @Get()
  findAll(@Query() query: QueryAttributesDto) {
    return this.service.findAll(query);
  }

  // Registered before ':id' so "catalog" is never parsed as an id.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.view', 'products.create', 'products.update')
  @Get('catalog')
  catalog(@Query() query: CatalogAttributesDto) {
    return this.service.catalog(query);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.view', 'products.create', 'products.update')
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('products.create', 'products.update')
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateAttributeDto) {
    return this.service.update(id, dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('products.create', 'products.update')
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }
}
