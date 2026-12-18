import { Throttle } from '@nestjs/throttler';
import {
  Controller, Get, Post, Body, Patch, Param, Delete, Query,
  DefaultValuePipe, ParseIntPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { SubscribersService } from './subscribers.service';
import { CreateSubscriberDto } from './dto/create-subscribers.dto';
import { UpdateSubscriberDto } from './dto/update-subscribers.dto';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { Role } from '@prisma/client';

@ApiTags('Subscribers')
@Controller('subscribers')
export class SubscribersController {
  constructor(private readonly service: SubscribersService) {}

  // anonymous write endpoint: tight per-IP limit against form spam
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Public()
  @Post()
  create(@Body() dto: CreateSubscriberDto) {
    return this.service.create(dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Get()
  @RequirePermissions('newsletter.manage_contacts')
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  findAll(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit?: number,
    @Query('search') search?: string,
  ) {
    return this.service.findAll({ page, limit, search });
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Get(':id')
  @RequirePermissions('newsletter.manage_contacts')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Patch(':id')
  @RequirePermissions('newsletter.manage_contacts')
  update(@Param('id') id: string, @Body() dto: UpdateSubscriberDto, @CurrentUser('id') adminId?: string) {
    return this.service.update(id, dto, adminId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Delete(':id')
  @RequirePermissions('newsletter.manage_contacts')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }
}
