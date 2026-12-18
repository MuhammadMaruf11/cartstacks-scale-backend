import {
  Controller, Get, Post, Body, Patch, Param, Delete, Query,
  DefaultValuePipe, ParseIntPipe, ParseBoolPipe, ParseFloatPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { DeliveryChargeService } from './delivery-charge.service';
import { CreateDeliveryChargeDto } from './dto/create-delivery-charge.dto';
import { UpdateDeliveryChargeDto } from './dto/update-delivery-charge.dto';
import { CreateDeliveryChargeRuleDto } from './dto/create-delivery-charge-rule.dto';
import { UpdateDeliveryChargeRuleDto } from './dto/update-delivery-charge-rule.dto';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '@prisma/client';

@ApiTags('Delivery Charge')
@Controller('delivery-charge')
export class DeliveryChargeController {
  constructor(private readonly service: DeliveryChargeService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Post()
  create(@Body() dto: CreateDeliveryChargeDto) {
    return this.service.create(dto);
  }

  // Rule routes declared before ':id' below so the literal "rules" segment
  // isn't swallowed by that param route.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Post('rules')
  createRule(@Body() dto: CreateDeliveryChargeRuleDto) {
    return this.service.createRule(dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Get('rules')
  findAllRules() {
    return this.service.findAllRules();
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Patch('rules/:id')
  updateRule(@Param('id') id: string, @Body() dto: UpdateDeliveryChargeRuleDto) {
    return this.service.updateRule(id, dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Delete('rules/:id')
  removeRule(@Param('id') id: string) {
    return this.service.removeRule(id);
  }

  @Public()
  @Get()
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'isActive', required: false, type: Boolean })
  findAll(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit?: number,
    @Query('isActive', new ParseBoolPipe({ optional: true })) isActive?: boolean,
  ) {
    return this.service.findAll({ page, limit, isActive });
  }

  @Public()
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  // Used by the storefront checkout to preview the delivery charge for the
  // selected zone before placing the order. The order-creation endpoint
  // recalculates this itself server-side, so this preview value is never
  // trusted as-is for the final charge.
  @Public()
  @Get(':id/calculate')
  @ApiQuery({ name: 'weight', required: true, type: Number })
  @ApiQuery({ name: 'orderAmount', required: false, type: Number })
  @ApiQuery({ name: 'quantity', required: false, type: Number })
  calculate(
    @Param('id') id: string,
    @Query('weight', new DefaultValuePipe(0), ParseFloatPipe) weight: number,
    @Query('orderAmount', new DefaultValuePipe(0), ParseFloatPipe) orderAmount?: number,
    @Query('quantity', new DefaultValuePipe(0), ParseIntPipe) quantity?: number,
  ) {
    return this.service.calculateForZone(id, weight, { orderAmount, totalQuantity: quantity });
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateDeliveryChargeDto) {
    return this.service.update(id, dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }
}
