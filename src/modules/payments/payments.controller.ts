import {
  Controller, Get, Post, Body, Patch, Param, Delete, Query,
  DefaultValuePipe, ParseIntPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { PaymentStatus } from '@prisma/client';
import { PaymentsService } from './payments.service';
import { CreatePaymentDto } from './dto/create-payments.dto';
import { UpdatePaymentDto } from './dto/update-payments.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { PermissionsService } from '../rbac/permissions.service';
import { Role } from '@prisma/client';
import { ForbiddenException } from '@nestjs/common';

@ApiTags('Payments')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly service: PaymentsService,
    private readonly permissions: PermissionsService,
  ) {}

  // Server-side authorization: recording money needs payments.record, and a
  // REFUND additionally needs payments.refund (checked here because the required
  // key depends on the request body; the guard above only admits holders of either).
  @Post()
  @RequirePermissions('payments.record', 'payments.refund')
  async create(@Body() dto: CreatePaymentDto, @CurrentUser('id') actorId: string) {
    const key = dto.status === PaymentStatus.REFUNDED ? 'payments.refund' : 'payments.record';
    if (!(await this.permissions.userHasAnyPermission(actorId, [key]))) {
      throw new ForbiddenException(`PERMISSION_DENIED: missing ${key}`);
    }
    return this.service.create(dto, actorId);
  }

  @Get()
  @RequirePermissions('accounting.view', 'payments.record', 'payments.refund')
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'orderId', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, enum: PaymentStatus })
  findAll(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit?: number,
    @Query('orderId') orderId?: string,
    @Query('status') status?: PaymentStatus,
  ) {
    return this.service.findAll({ page, limit, orderId, status });
  }

  @Get(':id')
  @RequirePermissions('accounting.view', 'payments.record', 'payments.refund')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Patch(':id')
  @RequirePermissions('payments.record')
  update(@Param('id') id: string, @Body() dto: UpdatePaymentDto, @CurrentUser('id') actorId: string) {
    return this.service.update(id, dto, actorId);
  }

  @Delete(':id')
  @RequirePermissions('payments.record')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }
}
