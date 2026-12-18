import {
  Controller, Get, Post, Body, Patch, Param, Delete, Query,
  ParseBoolPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { CouponsService } from './coupons.service';
import { CustomerCouponService } from './customer-coupon.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { CreateCouponDto } from './dto/create-coupons.dto';
import { UpdateCouponDto } from './dto/update-coupons.dto';
import { ValidateCouponDto } from './dto/validate-coupon.dto';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '@prisma/client';

@ApiTags('Coupons')
@Controller('coupons')
export class CouponsController {
  constructor(
    private readonly service: CouponsService,
    private readonly customerCoupons: CustomerCouponService,
  ) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Post()
  create(@Body() dto: CreateCouponDto) {
    return this.service.create(dto);
  }

  // P6: public endpoint that confirms whether a code exists — limit guessing.
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Public()
  @Post('validate')
  validate(@Body() dto: ValidateCouponDto) {
    return this.service.validate(dto);
  }

  // Homepage "Exclusive Offers & Coupons": exposes only admin-picked, currently valid, non-personal coupons.
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Public()
  @Get('public')
  @ApiQuery({ name: 'ids', required: true, type: String })
  findPublic(@Query('ids') ids?: string) {
    return this.service.findPublicByIds(typeof ids === 'string' ? ids.split(',').map((x) => x.trim()) : []);
  }

  // Logged-in customer's own post-order coupons — declared before ':id'.
  @ApiBearerAuth()
  @Get('my')
  findMine(@CurrentUser('id') customerId: string) {
    return this.customerCoupons.findMine(customerId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Get()
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'isActive', required: false, type: Boolean })
  @ApiQuery({ name: 'source', required: false, enum: ['generated', 'manual'] })
  @ApiQuery({ name: 'status', required: false, enum: ['ACTIVE', 'USED', 'EXPIRED', 'UPCOMING', 'INACTIVE'] })
  @ApiQuery({ name: 'search', required: false, type: String })
  findAll(
    // Raw strings on purpose: CouponsService clamps them (page >= 1, 1 <= limit <= 100, junk -> defaults) instead of 400-ing.
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('isActive', new ParseBoolPipe({ optional: true })) isActive?: boolean,
    @Query('source') source?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.service.findAll({ page, limit, isActive, source, status, search });
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateCouponDto) {
    return this.service.update(id, dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }
}
