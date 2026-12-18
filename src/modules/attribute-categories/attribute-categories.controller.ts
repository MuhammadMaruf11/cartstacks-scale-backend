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
import { AttributeCategoriesService } from './attribute-categories.service';
import { CreateAttributeCategoryDto } from './dto/create-attribute-categories.dto';
import { UpdateAttributeCategoryDto } from './dto/update-attribute-categories.dto';
import { QueryAttributeCategoriesDto } from './dto/query-attribute-categories.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';

// Attribute groups — see attributes.controller.ts for why reads are no longer
// public and why the existing products.* permissions are reused.
@ApiTags('Attribute Groups')
@ApiBearerAuth()
@Controller('attribute-categories')
export class AttributeCategoriesController {
  constructor(private readonly service: AttributeCategoriesService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('products.create', 'products.update')
  @Post()
  create(@Body() dto: CreateAttributeCategoryDto) {
    return this.service.create(dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.view', 'products.create', 'products.update')
  @Get()
  findAll(@Query() query: QueryAttributeCategoriesDto) {
    return this.service.findAll(query);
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
  update(@Param('id') id: string, @Body() dto: UpdateAttributeCategoryDto) {
    return this.service.update(id, dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('products.create', 'products.update')
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }
}
