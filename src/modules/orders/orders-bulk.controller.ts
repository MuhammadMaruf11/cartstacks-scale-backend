import { Body, Controller, HttpCode, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequireAllPermissions, RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OrdersBulkService } from './orders-bulk.service';
import { BulkOrderStatusDto } from './dto/bulk-order-status.dto';
import { OrderBulkActionsService } from './bulk-actions/order-bulk-actions.service';
import {
  BulkOrderDeleteDto,
  BulkOrderEditDto,
  BulkOrderExportDto,
  BulkOrderPaymentDto,
  BulkOrderRestoreDto,
} from './bulk-actions/dto/order-bulk-actions.dto';

@ApiTags('Orders - Bulk')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('orders/bulk')
export class OrdersBulkController {
  constructor(
    private readonly bulk: OrdersBulkService,
    // 11EG: payment / edit / delete / restore / export
    private readonly actions: OrderBulkActionsService,
  ) {}

  // Same coarse gate as PATCH /orders/:id/status. The exact permission for the
  // TARGET status is then enforced by OrdersBulkService (request level) and again
  // by OrdersService.updateStatus for every single order.
  // Bulk operations are their own permission (orders.bulk_update) ON TOP of the
  // per-status one: holding orders.ship alone allows shipping one order at a time,
  // not shipping a selection. Both are required (ALL-of for the bulk key, any-of
  // for the status family).
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.bulk_update')
  @RequirePermissions(
    'orders.process', 'orders.ship', 'orders.deliver', 'orders.cancel',
    'orders.return', 'orders.refund', 'orders.update',
  )
  @HttpCode(200)
  @Post('status')
  advanceStatus(@Body() dto: BulkOrderStatusDto, @CurrentUser('id') actorId: string) {
    return this.bulk.advanceStatus(dto, actorId);
  }

  // ---- PHASE 11EG ------------------------------------------------------------------------------------------------
  // Every route below needs orders.bulk_update PLUS the permission of the action itself (all-of), the same permission the
  // single-order route of that action needs. The service re-checks both, and each order is then processed by the same
  // single-order service (own transaction, own checks), so a bulk action can never do more than the single one.

  // Same any-of rule as PATCH /orders/:id/payment-status. Bulk sets PAID or UNPAID only.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.bulk_update')
  @RequirePermissions('orders.update', 'orders.deliver')
  @HttpCode(200)
  @Post('payment-status')
  setPaymentStatus(@Body() dto: BulkOrderPaymentDto, @CurrentUser('id') actorId: string) {
    return this.actions.setPaymentStatus(dto, actorId);
  }

  // Supported fields only (platform / delivery / discount / third-party payment text). Money fields additionally need
  // orders.edit_pricing, enforced by the service because it depends on the request body.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.bulk_update', 'orders.update')
  @HttpCode(200)
  @Post('edit')
  edit(@Body() dto: BulkOrderEditDto, @CurrentUser('id') actorId: string) {
    return this.actions.editMany(dto, actorId);
  }

  // Soft delete, same rule as DELETE /orders/:id (orderDeleteBlocker). Orders that do not qualify are refused per order.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.bulk_update', 'orders.delete')
  @HttpCode(200)
  @Post('delete')
  deleteMany(@Body() dto: BulkOrderDeleteDto, @CurrentUser('id') actorId: string) {
    return this.actions.deleteMany(dto, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.bulk_update', 'orders.restore')
  @HttpCode(200)
  @Post('restore')
  restoreMany(@Body() dto: BulkOrderRestoreDto, @CurrentUser('id') actorId: string) {
    return this.actions.restoreMany(dto, actorId);
  }

  // CSV download (the file carries customer data: orders.view AND orders.bulk_update, never cached).
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('orders.bulk_update', 'orders.view')
  @HttpCode(200)
  @Post('export')
  async exportOrders(@Body() dto: BulkOrderExportDto, @CurrentUser('id') actorId: string, @Res() res: Response) {
    const r = await this.actions.exportOrders(dto, actorId);
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${r.fileName}"`,
      'Cache-Control': 'no-store',
      'X-Orders-Exported': String(r.exported),
      'X-Orders-Skipped': String(r.skipped),
      'Access-Control-Expose-Headers': 'Content-Disposition, X-Orders-Exported, X-Orders-Skipped',
    });
    res.status(200).send(r.csv);
  }
}
