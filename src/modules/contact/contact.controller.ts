import { Throttle } from '@nestjs/throttler';
import {
  Controller, Get, Post, Body, Patch, Param, Delete, Query,
  DefaultValuePipe, ParseIntPipe, ParseBoolPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { ContactService } from './contact.service';
import { CreateContactMessageDto } from './dto/create-contact.dto';
import { UpdateContactMessageDto } from './dto/update-contact.dto';
import { CreateContactAddressDto, UpdateContactAddressDto } from './dto/contact-address.dto';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '@prisma/client';

@ApiTags('Contact')
@Controller('contact')
export class ContactController {
  constructor(private readonly service: ContactService) {}

  // Messages
  // anonymous write endpoint: tight per-IP limit against form spam
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Public()
  @Post()
  create(@Body() dto: CreateContactMessageDto) {
    return this.service.create(dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiBearerAuth()
  @Get()
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'isRead', required: false, type: Boolean })
  @ApiQuery({ name: 'search', required: false, type: String, description: 'Case number' })
  findAll(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit?: number,
    @Query('isRead', new ParseBoolPipe({ optional: true })) isRead?: boolean,
    @Query('search') search?: string,
  ) {
    return this.service.findAll({ page, limit, isRead, search });
  }

  // Addresses — declared before ':id' so they aren't swallowed by the param route
  @Public()
  @Get('addresses')
  findAllAddresses() {
    return this.service.findAllAddresses();
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Post('addresses')
  createAddress(@Body() dto: CreateContactAddressDto) {
    return this.service.createAddress(dto);
  }

  @Public()
  @Get('addresses/:id')
  findOneAddress(@Param('id') id: string) {
    return this.service.findOneAddress(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Patch('addresses/:id')
  updateAddress(@Param('id') id: string, @Body() dto: UpdateContactAddressDto) {
    return this.service.updateAddress(id, dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Delete('addresses/:id')
  removeAddress(@Param('id') id: string) {
    return this.service.removeAddress(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiBearerAuth()
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @ApiBearerAuth()
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateContactMessageDto) {
    return this.service.update(id, dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }
}
