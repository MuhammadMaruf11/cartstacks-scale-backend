import {
  Controller, Get, Post, Body, Patch, Param, Delete, Query as QueryParams,
  DefaultValuePipe, ParseIntPipe, ParseBoolPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { QueriesService } from './queries.service';
import { CreateQueryDto } from './dto/create-queries.dto';
import { UpdateQueryDto } from './dto/update-queries.dto';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '@prisma/client';

@ApiTags('FAQ / Queries')
@Controller('queries')
export class QueriesController {
  constructor(private readonly service: QueriesService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Post()
  create(@Body() dto: CreateQueryDto) {
    return this.service.create(dto);
  }

  @Public()
  @Get()
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'isActive', required: false, type: Boolean })
  findAll(
    @QueryParams('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @QueryParams('limit', new DefaultValuePipe(50), ParseIntPipe) limit?: number,
    @QueryParams('isActive', new ParseBoolPipe({ optional: true })) isActive?: boolean,
  ) {
    return this.service.findAll({ page, limit, isActive });
  }

  @Public()
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateQueryDto) {
    return this.service.update(id, dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }
}
