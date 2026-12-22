import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  DefaultValuePipe,
  ParseIntPipe,
  UseGuards,
  Req,
  Headers,
} from '@nestjs/common';
import { OrderPlatformService } from './platform/order-platform.service';
import type { Request } from 'express';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { OrderStatus, PaymentStatus } from '@prisma/client';
import { OrdersService } from './orders.service';
import { OrderCrudService } from './crud/order-crud.service';
import { OrderOriginService } from './order-origin.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notifications.contract';
import { CreateOrderDto } from './dto/create-orders.dto';
import { QuoteOrderDto } from './dto/quote-order.dto';
import { UpdateOrderDto } from './dto/update-orders.dto';
import { UpdateOrderStatusDto, UpdateFailedDeliveryStatusDto } from './dto/update-order-status.dto';
import { UpdatePaymentStatusDto } from './dto/update-payment-status.dto';
import { UpdatePaymentMethodDto } from './dto/update-payment-method.dto';
import { TrackOrderDto } from './dto/track-order.dto';
import { Public } from '../../common/decorators/public.decorator';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';
import { Throttle } from '@nestjs/throttler';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { AdminCreateOrderDto } from './dto/admin-create-order.dto';
import { UpdateOrderItemsDto } from './dto/update-order-items.dto';
import { DeleteOrderDto } from './dto/delete-order.dto';

@ApiTags('Orders')
@Controller('orders')
export class OrdersController {
  constructor(
    private readonly ordersService: OrdersService,
    private readonly originService: OrderOriginService,
    private readonly notifications: NotificationsService,
    // 11EB-F: kind-aware routing of the legacy /orders/:id detail/items edits
    private readonly orderCrud: OrderCrudService,
    // 11EE: unified platform identity (list of platforms, identity lookup)
    private readonly platforms: OrderPlatformService,
  ) {}

  // Placed from the storefront checkout — no account required (guest checkout).
  // Guest checkout must keep working, so this stays @Public() (no rejection
  // for anonymous callers) — but OptionalJwtAuthGuard still verifies and
  // attaches req.user when a real token IS present, so a logged-in
  // customer's identity comes from their JWT, never from the request body.
  // See orders.service.create(): dto.customerId is no longer trusted.
  // Stricter than the global 100 req/min limit: order placement is the most
  // abuse-prone public write endpoint.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Post()
  async create(
    @Body() dto: CreateOrderDto,
    @Req() req: Request,
    @CurrentUser('id') authenticatedCustomerId?: string,
  ) {
    // Approximate IP-based origin: cheap, synchronous, never able to fail the order.
    const { origin, rawIp } = this.originService.fromRequest(req);
    // Once this resolves, the order is COMMITTED in PostgreSQL. Everything after it is best-effort: nothing below may
    // turn that success into an error response (the customer would retry, and a lost response must never look like a
    // failed order).
    const { order, replayed } = await this.ordersService.createWithMeta(dto, authenticatedCustomerId, { origin, requireDeliveryLocation: true });
    // A replay (same idempotency key) returns the ORIGINAL order; its one-time side effects already ran.
    if (!replayed && order && typeof order === 'object' && 'id' in order) {
      try {
        this.originService.lookupLater(String(order.id), rawIp, !!origin.originGeoSource);
      } catch {
        // informational only
      }
      // Real customer event: tell admins who can view orders. Persisted first; never fails the order
      // (notifyBestEffort logs instead of throwing; dedupeKey makes a repeat harmless).
      await this.notifications.notifyBestEffort({
        type: NOTIFICATION_TYPES.orderCreated,
        message: `New order ${(order as { orderNumber?: string }).orderNumber ?? ''}`.trim(),
        relatedType: 'order',
        relatedId: String(order.id),
        link: `/admin/sales/orders/${String(order.id)}`,
        permission: 'orders.view',
        dedupeKey: `order:${String(order.id)}`,
      });
    }
    return order;
  }

  // Checkout preview: prices the cart exactly as POST /orders would
  // (delivery charge, platform fee, coupon) without persisting anything.
  // Public, so it has its own throttle; returns totals only. Declared before
  // ':id' routes as a literal path.
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Public()
  @Post('quote')
  quote(@Body() dto: QuoteOrderDto) {
    return this.ordersService.quote(dto);
  }

  // GUEST ORDER TRACKING FIX (see latest audit, item 6) — narrow, public,
  // verification-gated lookup (see OrdersService.trackOrder for exactly
  // what it checks and returns). Declared as its own literal path, not
  // reachable via ':id' below.
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Public()
  @Post('track')
  track(@Body() dto: TrackOrderDto) {
    return this.ordersService.trackOrder(dto.orderNumber, dto.phone);
  }

  // ADMIN MANUAL ORDER — same pipeline as the storefront (see
  // OrdersService.createAsAdmin). Two literal paths, declared before ':id'.
  // Backend-enforced: account tier (Roles) AND the granular orders.create
  // permission; the creating admin is taken from the verified JWT.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.create')
  @ApiBearerAuth()
  @Get('admin/products')
  @ApiQuery({ name: 'search', required: false, type: String })
  searchProducts(@Query('search') search?: string) {
    return this.ordersService.searchProductsForOrder(search);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.create')
  @ApiBearerAuth()
  @Post('admin/preview')
  previewAsAdmin(@Body() dto: AdminCreateOrderDto, @CurrentUser('id') adminId: string) {
    return this.ordersService.previewAsAdmin(dto, adminId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.create')
  @ApiBearerAuth()
  @Post('admin')
  createAsAdmin(@Body() dto: AdminCreateOrderDto, @CurrentUser('id') adminId: string) {
    return this.ordersService.createAsAdmin(dto, adminId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.view')
  @ApiBearerAuth()
  @Get()
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, enum: OrderStatus })
  @ApiQuery({ name: 'paymentStatus', required: false, enum: PaymentStatus })
  @ApiQuery({ name: 'dateFrom', required: false, type: String })
  @ApiQuery({ name: 'dateTo', required: false, type: String })
  @ApiQuery({ name: 'paymentMethod', required: false, type: String })
  @ApiQuery({ name: 'source', required: false, enum: ['admin', 'storefront'] })
  @ApiQuery({ name: 'sourcePlatform', required: false, type: String })
  // 11EG: platform name/key from GET /orders/platforms ("Bikubuy" = website orders)
  @ApiQuery({ name: 'platform', required: false, type: String })
  // 11EK: matches ProductVariation.sku through the order items
  @ApiQuery({ name: 'sku', required: false, type: String })
  @ApiQuery({ name: 'sortBy', required: false, enum: ['createdAt', 'total', 'orderNumber', 'status'] })
  @ApiQuery({ name: 'sortOrder', required: false, enum: ['asc', 'desc'] })
  findAll(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit?: number,
    @Query('search') search?: string,
    @Query('status') status?: OrderStatus,
    @Query('paymentStatus') paymentStatus?: PaymentStatus,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('paymentMethod') paymentMethod?: string,
    @Query('source') source?: 'admin' | 'storefront' | 'imported',
    @Query('sourcePlatform') sourcePlatform?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('platform') platform?: string,
    @Query('sku') sku?: string,
  ) {
    // 11ED-A: the normal list ALWAYS excludes soft-deleted orders (no ?deleted= switch any more: it only needed
    // orders.view). Deleted orders are listed by GET /orders/deleted below, behind its own permission.
    return this.ordersService.findAll({
      page, limit, search, status, paymentStatus, dateFrom, dateTo, paymentMethod,
      source: source === 'admin' || source === 'storefront' || source === 'imported' ? source : undefined,
      sourcePlatform: sourcePlatform as any,
      platform: platform?.trim() ? platform.trim().slice(0, 80) : undefined,
      sku: sku?.trim() ? sku.trim().slice(0, 100) : undefined,
      sortBy: sortBy as any,
      sortOrder: sortOrder === 'asc' ? 'asc' : 'desc',
    });
  }

  // PHASE 11EE — unified platform identity (read-only; same orders.view permission as the order list; no new permission key).
  // Declared BEFORE ':id' so 'platforms' / 'identity' are not read as order ids.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.view')
  @ApiBearerAuth()
  @Get('platforms')
  listPlatforms() {
    return this.platforms.list();
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.view')
  @ApiBearerAuth()
  @Get('identity')
  @ApiQuery({ name: 'platform', required: true, type: String })
  @ApiQuery({ name: 'platformOrderId', required: true, type: String })
  lookupIdentity(@Query('platform') platform?: string, @Query('platformOrderId') platformOrderId?: string) {
    return this.platforms.lookup(platform, platformOrderId);
  }

  // PHASE 11EI — cross-order audit search. Declared BEFORE ':id' (so 'audit' is not read as an id). Needs orders.audit.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.audit')
  @ApiBearerAuth()
  @Get('audit/events')
  auditSearch(
    @Query('type') type?: string,
    @Query('actorId') actorId?: string,
    @Query('channel') channel?: string,
    @Query('orderNumber') orderNumber?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit', new DefaultValuePipe(100), ParseIntPipe) limit?: number,
  ) {
    const d = (v?: string) => {
      if (!v) return undefined;
      const t = new Date(v);
      if (Number.isNaN(t.getTime())) throw new BadRequestException(`Invalid date "${v}"`);
      return t;
    };
    return this.ordersService.searchAuditEvents({ type, actorId, channel, orderNumber, from: d(from), to: d(to), limit });
  }

  // PHASE 11ED-A — the Deleted Orders (trash) list. Separate route + separate permission: whoever may delete or restore
  // orders may look at the trash; plain orders.view does NOT. Declared BEFORE ':id' so 'deleted' is not read as an id.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.restore', 'orders.delete')
  @ApiBearerAuth()
  @Get('deleted')
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'source', required: false, enum: ['admin', 'storefront'] })
  @ApiQuery({ name: 'sortBy', required: false, enum: ['createdAt', 'total', 'orderNumber', 'status'] })
  @ApiQuery({ name: 'sortOrder', required: false, enum: ['asc', 'desc'] })
  findDeleted(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit?: number,
    @Query('search') search?: string,
    @Query('source') source?: 'admin' | 'storefront' | 'imported',
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    return this.ordersService.findAll({
      page, limit, search,
      source: source === 'admin' || source === 'storefront' || source === 'imported' ? source : undefined,
      sortBy: sortBy as any,
      sortOrder: sortOrder === 'asc' ? 'asc' : 'desc',
      deleted: 'only',
    });
  }

  // Any authenticated user (customers included) can see their own order
  // history — declared before ':id' so it isn't swallowed by that route.
  @Get('my')
  @ApiBearerAuth()
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  findMyOrders(
    @CurrentUser('id') customerId: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit?: number,
  ) {
    return this.ordersService.findByCustomer(customerId, { page, limit });
  }

  // Real counts derived from the logged-in customer's own orders — declared
  // before ':id' for the same reason as 'my' above.
  @Get('my/dashboard')
  @ApiBearerAuth()
  myDashboard(@CurrentUser('id') customerId: string) {
    return this.ordersService.getMyDashboard(customerId);
  }

  // Also declared before ':id' — verifies ownership, unlike the public
  // lookup below which only supports guest tracking by order number.
  @Get('my/:id/timeline')
  @ApiBearerAuth()
  myTimeline(@CurrentUser('id') customerId: string, @Param('id') id: string) {
    return this.ordersService.getMyTimeline(customerId, id);
  }

  @Get('my/:id')
  @ApiBearerAuth()
  findMyOrderDetail(@CurrentUser('id') customerId: string, @Param('id') id: string) {
    return this.ordersService.findMyOrder(customerId, id);
  }

  // SECURITY FIX: this was previously @Public(), which let anyone fetch any
  // customer's full order (name, phone, email, address, items, payments) by
  // guessing/incrementing an id or order number. The only real caller is the
  // admin order-detail page (admin/sales/orders/[id]), so this is now
  // restricted the same way findAll() above is. There is no actual guest
  // "track my order" feature in the frontend today — if one is added later,
  // it should be a separate, narrower endpoint that verifies the requester
  // via order number + phone/email, not this admin lookup.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.view')
  @ApiBearerAuth()
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.ordersService.findOne(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.view')
  @ApiBearerAuth()
  @Get(':id/history')
  history(@Param('id') id: string) {
    return this.ordersService.getHistory(id);
  }

  // PHASE 11EI — full audit trail (old/new values) of one order, also for soft-deleted / offloaded / vanished orders.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.audit')
  @ApiBearerAuth()
  @Get(':id/audit')
  audit(@Param('id') id: string) {
    return this.ordersService.getAuditTrail(id);
  }

  // PHASE 11CB — typed change history (who / when / what changed) of one order, newest first.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.view')
  @ApiBearerAuth()
  @Get(':id/events')
  events(@Param('id') id: string) {
    return this.ordersService.getChangeHistory(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.update')
  @ApiBearerAuth()
  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateOrderDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.orderCrud.updateDetailsAnyKind(id, dto, actorId);
  }

  // Item / quantity edit of a PENDING order. Same permission as the other order edits (orders.update); the safety
  // rules (PENDING only, unpaid, not imported, stock-consistent) live in OrdersService.updateItems.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.update')
  @ApiBearerAuth()
  @Patch(':id/items')
  async updateItems(
    @Param('id') id: string,
    @Body() dto: UpdateOrderItemsDto,
    @CurrentUser('id') actorId: string,
    // Optional replay key (16-100 URL-safe chars): a retry of the same edit with the same key never moves stock twice.
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    await this.orderCrud.assertLegacyItemsEditAllowed(id);
    return this.ordersService.updateItems(id, dto, actorId, idempotencyKey);
  }

  // The permission needed depends on the TARGET status (cancel / ship /
  // deliver / return / refund / process) and is checked in
  // OrdersService.updateStatus; here the caller just needs to be able to
  // move orders at all.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.return', 'orders.update')
  @ApiBearerAuth()
  @Patch(':id/failed-delivery-status')
  setFailedDeliveryStatus(
    @Param('id') id: string,
    @Body() dto: UpdateFailedDeliveryStatusDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.ordersService.setFailedDeliveryStatus(id, dto.status, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions(
    'orders.process', 'orders.ship', 'orders.deliver', 'orders.cancel',
    'orders.return', 'orders.refund', 'orders.update',
  )
  @ApiBearerAuth()
  @Patch(':id/status')
  updateStatus(
    @Param('id') id: string,
    @Body() dto: UpdateOrderStatusDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.ordersService.updateStatus(id, dto.status, actorId);
  }

  // MINI PHASE 00G - SUPER ADMIN ONLY. Moves an order to PROCESSING from ANY other status and opens the Super Admin edit window.
  // @Roles(SUPER_ADMIN) is the guard (ADMIN / STAFF get 403 ROLE_NOT_ALLOWED, a missing/invalid token 401); OrdersService re-checks
  // the actor's stored role. This is NOT a general status override: the target is fixed to PROCESSING and there is no body.
  @Roles(Role.SUPER_ADMIN)
  @RequirePermissions('orders.view')
  @ApiBearerAuth()
  @Get(':id/override/processing')
  processingOverrideState(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.ordersService.getProcessingOverrideState(id, actorId);
  }

  @Roles(Role.SUPER_ADMIN)
  @RequirePermissions('orders.process')
  @ApiBearerAuth()
  @Post(':id/override/processing')
  overrideToProcessing(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.ordersService.overrideToProcessing(id, actorId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.update', 'orders.deliver')
  @ApiBearerAuth()
  @Patch(':id/payment-status')
  updatePaymentStatus(
    @Param('id') id: string,
    @Body() dto: UpdatePaymentStatusDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.ordersService.updatePaymentStatus(id, dto.status, actorId);
  }

  @Roles(Role.SUPER_ADMIN)
  @RequirePermissions('orders.update')
  @ApiBearerAuth()
  @Patch(':id/payment-method')
  updatePaymentMethod(
    @Param('id') id: string,
    @Body() dto: UpdatePaymentMethodDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.ordersService.updatePaymentMethod(id, dto.paymentMethod, actorId);
  }

  // Only CANCELLED orders can be deleted. A PENDING order still holds reserved
  // stock (deducted at creation) and is rejected with 400 — cancel it first via
  // PATCH status (that path restocks and writes the ledger). See OrdersService.remove().
  // Deleting a record is its own permission (orders.delete), separate from
  // cancelling (orders.cancel), so a Super Admin can grant one without the other.
  // Access is decided by that permission, not by a hardcoded account tier: the
  // Roles() line is only the "is this a back-office token at all" gate that every
  // other order route carries.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.delete')
  @ApiBearerAuth()
  @Delete(':id')
  remove(
    @Param('id') id: string,
    @CurrentUser('id') actorId: string,
    @Body() dto?: DeleteOrderDto,
  ) {
    return this.ordersService.remove(id, actorId, dto?.reason);
  }

  // PHASE 11CC — restore a soft-deleted order. Own permission (orders.restore), separate from orders.delete.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('orders.restore')
  @ApiBearerAuth()
  @Post(':id/restore')
  restore(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.ordersService.restore(id, actorId);
  }
}
