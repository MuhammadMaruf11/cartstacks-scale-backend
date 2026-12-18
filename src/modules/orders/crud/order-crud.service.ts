/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { assertNotHistoricalOrder } from '../order-historical.guard';
import { ensureOrderPlatform, findPlatformDuplicate, isPlatformIdentityConflict } from '../platform/order-platform.tx';
import { withOrderIdentity } from '../platform/order-platform.util';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { PermissionsService } from '../../rbac/permissions.service';
import { AuditLogService } from '../../rbac/audit-log.service';
import { OrdersService, MAX_PAGE_SIZE } from '../orders.service';
import { roundMoney } from '../../../common/utils/money.util';
import { allocateOrderNumber, resolveOrderStoreId } from '../numbering/order-number.db';
import { OrderNumberCollisionError } from '../numbering/order-number.util';
import { buildOrderSnapshotFields, recordOrderEvent } from '../order-foundation.util';
import { diffFields, DETAIL_FIELDS, PRICING_FIELDS } from '../order-audit.util';
import { decidePlatformChange, type PlatformRequest } from '../platform/order-platform-rules.util';
import { planOrderStockDelta } from '../order-stock-delta.util';
import { applyOrderStockMoves, InsufficientStockError } from '../order-stock.tx';
import { classifyCodDeliveryCategory } from '../../../common/bd-address/bd-address.util';
import { codFeeApplies, paymentMethodFeeSnapshot, FEE_KIND_COD } from '../cod-fee.util';

const pickMoney = (o: any) => Object.fromEntries(Object.keys(PRICING_FIELDS).filter((k) => o[k] !== undefined).map((k) => [k, Number(o[k] ?? 0)]));
import { diffOrderLines, staffActor } from '../order-history.util';
import {
  buildSkuIndex,
  distinctImportSkus,
  importSkuKey,
  importSkuWhere,
  lineSkuProblem,
  skuProblemMessage,
} from '../import/order-import-sku.util';
import {
  ORDER_STATUS_VALUES,
  PAYMENT_STATUS_VALUES,
  classifyOrderKind,
  computeTotals,
  immutableFieldsPresent,
  orderKindMismatchMessage,
  pricingFieldsTouched,
  sameJson,
  thirdPartyMoneyEditBlocker,
  validateThirdPartyCreate,
  validateThirdPartyPatchFields,
  buildAddressSnapshot,
  addressSnapshotProblems,
  type NormalizedThirdPartyOrder,
  type OrderKind,
} from './order-crud.util';
import type { CreateThirdPartyOrderDto, UpdateThirdPartyOrderDto, UpdateWebsiteOrderDto } from './dto/order-crud.dto';
import type { AdminCreateOrderDto } from '../dto/admin-create-order.dto';
import type { UpdateOrderDto } from '../dto/update-orders.dto';
import type { UpdateOrderItemsDto } from '../dto/update-order-items.dto';

export const IMPORT_PERMISSION = 'orders.import';

export interface OrderListQuery {
  page?: number;
  limit?: number;
  search?: string;
  status?: string;
  paymentStatus?: string;
  dateFrom?: string;
  dateTo?: string;
  sourceName?: string;
  sortBy?: string;
  sortOrder?: string;
}

/** An external order that already exists (same source + external id). Mapped to 409 (single) or DUPLICATE (bulk). */
export class DuplicateThirdPartyOrderError extends Error {
  constructor(readonly orderNumber: string) {
    super(`Already recorded as order ${orderNumber}`);
    this.name = 'DuplicateThirdPartyOrderError';
  }
}

export type BulkResultStatus = 'CREATED' | 'DUPLICATE' | 'INVALID' | 'FAILED';
export interface BulkResultRow {
  index: number;
  externalOrderId: string | null;
  status: BulkResultStatus;
  orderId?: string;
  orderNumber?: string;
  errors?: string[];
}

/**
 * PHASE 11EB - order CRUD for the two kinds of order: Bikubuy WEBSITE orders and THIRD_PARTY (imported) orders.
 *
 * Website orders keep their existing workflows: creation, item edits, status and payment changes are DELEGATED to
 * OrdersService (checkout pipeline, stock, coupons, ledger untouched). This service adds the source guard in front of
 * them, so a website endpoint can never reach a third-party order and the other way round.
 *
 * Third-party orders are written here, in one database transaction each, and are stock-neutral by construction: no
 * inventory change, no stock ledger row, no coupon claim, no payment row, no e-mail job - exactly the CSV importer's
 * rules. Their figures are the source's own (never re-priced from the Bikubuy catalog).
 */
@Injectable()
export class OrderCrudService {
  private readonly logger = new Logger(OrderCrudService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly auditLog: AuditLogService,
    private readonly orders: OrdersService,
  ) {}

  // ------------------------------------------------------------------------------------------ shared helpers

  // Defence in depth: the controller guards already enforce these, the service re-checks so it stays safe if it is ever
  // called from another entry point. A missing actor is never trusted.
  private async requirePermission(actorId: string | undefined, key: string, message: string) {
    if (!actorId || !(await this.permissions.userHasPermission(actorId, key))) {
      throw new ForbiddenException(message);
    }
  }

  private async audit(entry: { actorId?: string | null; action: string; entityId: string; before?: unknown; after?: unknown }) {
    if (!this.auditLog) return;
    try {
      await this.auditLog.record({ ...entry, actorId: entry.actorId ?? null, module: 'orders' });
    } catch (err) {
      this.logger.warn(`Failed to write audit log (${entry.action}) for order ${entry.entityId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Loads a live order (id or order number) and proves it belongs to the endpoint's kind. */
  async getOrderOfKind(id: string, kind: OrderKind) {
    const order = await this.orders.findOne(id);
    const actual = classifyOrderKind(order as any);
    if (actual !== kind) throw new NotFoundException(orderKindMismatchMessage(actual, kind));
    return order;
  }

  // ------------------------------------------------------------------------------------------ reads (both kinds)

  list(kind: OrderKind, q: OrderListQuery) {
    if (q.status && !(ORDER_STATUS_VALUES as readonly string[]).includes(q.status)) throw new BadRequestException('Invalid status');
    if (q.paymentStatus && !(PAYMENT_STATUS_VALUES as readonly string[]).includes(q.paymentStatus)) throw new BadRequestException('Invalid paymentStatus');
    const page = Math.max(1, Math.floor(Number(q.page) || 1));
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(q.limit) || 20)));
    return this.orders.findAll({
      page,
      limit,
      search: q.search,
      // exact (case-insensitive) source filter, applied on top of - never instead of - the free-text search
      ...(kind === 'THIRD_PARTY' && q.sourceName?.trim() ? { sourceName: q.sourceName.trim() } : {}),
      status: q.status as OrderStatus | undefined,
      paymentStatus: q.paymentStatus as PaymentStatus | undefined,
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      sortBy: q.sortBy as any,
      sortOrder: q.sortOrder === 'asc' ? 'asc' : 'desc',
      kind,
    });
  }

  async detail(kind: OrderKind, id: string) {
    // 11EE: every order is returned with its unified identity (platform / platform order id / internal / external number)
    return withOrderIdentity((await this.getOrderOfKind(id, kind)) as any);
  }

  // ------------------------------------------------------------------------------------------ website orders

  /** Create = the existing manual-order pipeline (pricing, stock, coupon, delivery, numbering all unchanged). */
  async createWebsite(dto: AdminCreateOrderDto, actorId: string) {
    await this.requirePermission(actorId, 'orders.create', 'Creating an order requires the "orders.create" permission.');
    return this.orders.createAsAdmin(dto, actorId);
  }

  async updateWebsite(id: string, dto: UpdateWebsiteOrderDto, actorId: string) {
    await this.requirePermission(actorId, 'orders.update', 'Editing an order requires the "orders.update" permission.');
    const order = await this.getOrderOfKind(id, 'WEBSITE');
    const problems = addressSnapshotProblems(dto.shippingAddressSnapshot);
    if (problems.length) throw new BadRequestException(problems);
    const { shippingAddressSnapshot, ...rest } = dto as any;
    const patch: Record<string, unknown> = { ...rest };
    // 11EK platform rule R1: a website order stays on the Website platform. A request that re-sends the CURRENT platform values is
    // accepted (and ignored); any different value is refused. (11EG allowed staff-entered orders to be re-assigned; that is gone.)
    const verdict = decidePlatformChange(
      {
        kind: 'WEBSITE', status: (order as any).status, paymentStatus: (order as any).paymentStatus, hasInvoice: !!(order as any).invoice,
        paymentCount: ((order as any).payments ?? []).length, sourcePlatform: (order as any).sourcePlatform ?? null, sourceName: (order as any).sourceName ?? null,
      },
      { sourcePlatform: (dto as any).sourcePlatform, sourceName: (dto as any).sourceName },
    );
    const urlMoved = (dto as any).sourceUrl !== undefined && ((dto as any).sourceUrl ?? '') !== ((order as any).sourceUrl ?? '');
    if (verdict.problems.length || urlMoved) {
      throw new BadRequestException({ code: 'WEBSITE_PLATFORM_LOCKED', message: verdict.problems[0] ?? 'A website order always stays on the Website platform. It cannot be moved to another platform.' });
    }
    delete patch.sourcePlatform;
    delete patch.sourceName;
    delete patch.sourceUrl;
    if (shippingAddressSnapshot !== undefined) {
      const snap = buildAddressSnapshot(shippingAddressSnapshot);
      // plain JSON, and no write at all when it did not change
      if (!sameJson(snap, (order as any).shippingAddressSnapshot)) patch.shippingAddressSnapshot = snap ?? Prisma.DbNull;
    }
    if (Object.values(patch).every((v) => v === undefined)) throw new BadRequestException('Nothing to update');
    return this.orders.update(order.id, patch as any, actorId);
  }

  async updateWebsiteItems(id: string, dto: UpdateOrderItemsDto, actorId: string, idempotencyKey?: string | null) {
    await this.requirePermission(actorId, 'orders.update', 'Editing an order requires the "orders.update" permission.');
    const order = await this.getOrderOfKind(id, 'WEBSITE');
    // orders.edit_pricing for price overrides is enforced inside OrdersService.updateItems
    return this.orders.updateItems(order.id, dto, actorId, idempotencyKey);
  }

  // ------------------------------------------------------------------------------------------ status (both kinds)

  /** Per-target-status permission (cancel / ship / deliver / ...) is enforced inside OrdersService.updateStatus. */
  async setStatus(kind: OrderKind, id: string, status: OrderStatus, actorId: string) {
    const order = await this.getOrderOfKind(id, kind);
    return this.orders.updateStatus(order.id, status, actorId);
  }

  async setPaymentStatus(kind: OrderKind, id: string, status: PaymentStatus, actorId: string) {
    const order = await this.getOrderOfKind(id, kind);
    return this.orders.updatePaymentStatus(order.id, status, actorId);
  }

  // ------------------------------------------------------------------------------------------ third-party create

  async createThirdParty(dto: CreateThirdPartyOrderDto, actorId: string) {
    await this.requirePermission(actorId, IMPORT_PERMISSION, `Creating third-party orders requires the "${IMPORT_PERMISSION}" permission.`);
    const { problems, value } = validateThirdPartyCreate(dto as any);
    if (!value) throw new BadRequestException(problems);
    try {
      const id = await this.persistThirdParty(value, actorId);
      await this.audit({
        actorId,
        action: 'order.third_party_create',
        entityId: id,
        after: { source: value.sourceName, externalOrderId: value.externalOrderId, itemCount: value.lines.length, total: String(value.totals.total) },
      });
      return this.orders.findOne(id);
    } catch (err) {
      if (err instanceof DuplicateThirdPartyOrderError) {
        throw new ConflictException({ code: 'DUPLICATE_EXTERNAL_ORDER', message: `This external order is already recorded as order ${err.orderNumber}` });
      }
      throw err;
    }
  }

  /** Each order is its own transaction (all of it commits or none of it); one bad order never blocks the others. */
  async createThirdPartyBulk(orders: CreateThirdPartyOrderDto[], actorId: string) {
    await this.requirePermission(actorId, IMPORT_PERMISSION, `Creating third-party orders requires the "${IMPORT_PERMISSION}" permission.`);
    const results: BulkResultRow[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < orders.length; index++) {
      const dto = orders[index];
      const externalOrderId = typeof dto?.externalOrderId === 'string' ? dto.externalOrderId.trim().slice(0, 120) || null : null;
      const { problems, value } = validateThirdPartyCreate(dto as any);
      if (!value) {
        results.push({ index, externalOrderId, status: 'INVALID', errors: problems });
        continue;
      }
      const key = `${value.sourceName}\u0000${value.externalOrderId}`;
      if (seen.has(key)) {
        results.push({ index, externalOrderId, status: 'DUPLICATE', errors: ['appears more than once in this request'] });
        continue;
      }
      seen.add(key);
      try {
        const id = await this.persistThirdParty(value, actorId);
        const row = await this.prisma.order.findUnique({ where: { id }, select: { orderNumber: true } });
        results.push({ index, externalOrderId, status: 'CREATED', orderId: id, orderNumber: row?.orderNumber });
        await this.audit({
          actorId,
          action: 'order.third_party_create',
          entityId: id,
          after: { source: value.sourceName, externalOrderId: value.externalOrderId, itemCount: value.lines.length, total: String(value.totals.total), bulk: true },
        });
      } catch (err) {
        if (err instanceof DuplicateThirdPartyOrderError) {
          results.push({ index, externalOrderId, status: 'DUPLICATE', orderNumber: err.orderNumber, errors: [err.message] });
        } else if (err instanceof BadRequestException) {
          const msg: any = (err.getResponse() as any)?.message ?? err.message;
          results.push({ index, externalOrderId, status: 'INVALID', errors: (Array.isArray(msg) ? msg : [String(msg)]).map((m: unknown) => String(m).slice(0, 300)) });
        } else {
          // class / Prisma code only: a Prisma error message embeds the failing query's data (customer name, phone ...)
          this.logger.error(`Third-party order ${index} failed: ${err instanceof Error ? err.name : 'error'}${(err as any)?.code ? ` ${(err as any).code}` : ''}`);
          results.push({ index, externalOrderId, status: 'FAILED', errors: ['Unexpected error while recording this order'] });
        }
      }
    }
    const count = (s: BulkResultStatus) => results.filter((r) => r.status === s).length;
    return {
      total: results.length,
      created: count('CREATED'),
      duplicates: count('DUPLICATE'),
      invalid: count('INVALID'),
      failed: count('FAILED'),
      results,
    };
  }

  /** Resolves lines to variations by id or by SKU (case-insensitive, ambiguous SKUs rejected, never guessed). */
  private async resolveLines(tx: any, lines: Array<{ productVariationId: string | null; sku: string | null }>) {
    const ids = [...new Set(lines.map((l) => l.productVariationId).filter(Boolean) as string[])];
    const skus = distinctImportSkus(lines.filter((l) => !l.productVariationId).map((l) => l.sku));
    const select = { id: true, sku: true, productId: true, product: { select: { id: true, name: true } } };
    const byId = ids.length ? await tx.productVariation.findMany({ where: { id: { in: ids } }, select }) : [];
    const bySku = skus.length ? await tx.productVariation.findMany({ where: importSkuWhere(skus), select }) : [];
    const idMap = new Map<string, any>(byId.map((v: any) => [v.id, v]));
    const skuIndex = buildSkuIndex(bySku as any[], skus);
    const problems: string[] = [];
    const resolved = lines.map((l) => {
      if (l.productVariationId) {
        const v = idMap.get(l.productVariationId);
        if (!v) problems.push('a productVariationId does not match any catalog product variation');
        return v ?? null;
      }
      const p = lineSkuProblem(l.sku, skuIndex);
      if (p) {
        problems.push(skuProblemMessage(p));
        return null;
      }
      return skuIndex.byKey.get(importSkuKey(l.sku)) ?? null;
    });
    if (problems.length) throw new BadRequestException([...new Set(problems)].slice(0, 5));
    const distinct = new Set(resolved.map((v: any) => v.id));
    if (distinct.size !== resolved.length) throw new BadRequestException('the same variation appears more than once; combine the quantities');
    return resolved as any[];
  }

  private itemRows(lines: NormalizedThirdPartyOrder['lines'], variations: any[]) {
    return lines.map((l, i) => {
      const v = variations[i];
      return {
        productId: v.productId,
        productVariationId: v.id,
        productNameSnapshot: v.product.name,
        // the SKU as the source sent it when it was used to match, else the variation's own
        skuSnapshot: l.sku ?? v.sku ?? null,
        unitPrice: roundMoney(l.unitPrice),
        quantity: l.quantity,
        lineTotal: roundMoney(l.unitPrice * l.quantity),
      };
    });
  }

  // Thin seams over the shared numbering module (the same allocation the importer and checkout use).
  protected resolveStore(tx: any, productIds: string[]): Promise<string | null> {
    return resolveOrderStoreId(tx, productIds);
  }
  protected allocateNumber(tx: any, storeId: string | null) {
    return allocateOrderNumber(tx, { storeId });
  }

  /** One order = one transaction. Retries the WHOLE transaction when a generated order number collided. */
  private async persistThirdParty(o: NormalizedThirdPartyOrder, actorId: string): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          const dupe = await tx.order.findFirst({
            where: { importSource: o.sourceName, externalOrderId: o.externalOrderId },
            select: { orderNumber: true },
          });
          if (dupe) throw new DuplicateThirdPartyOrderError(dupe.orderNumber);
          // 11EE: ONE platform identity for every creator. "Daraz" / "daraz " are the same platform; the duplicate check also
          // covers pre-11EE rows whose importSource differs only in letter case.
          const platform = await ensureOrderPlatform(tx, o.sourceName);
          if (platform) {
            const dupe2 = await findPlatformDuplicate(tx, platform, o.externalOrderId);
            if (dupe2) throw new DuplicateThirdPartyOrderError(dupe2.orderNumber);
          }

          const variations = await this.resolveLines(tx, o.lines);
          const storeId = await this.resolveStore(tx, variations.map((v: any) => v.productId));
          const allocated = await this.allocateNumber(tx, storeId);
          let created: { id: string };
          try {
            created = await tx.order.create({
              data: {
                orderNumber: allocated.orderNumber,
                orderNumberSource: allocated.source,
                externalOrderNumber: allocated.externalOrderNumber,
                storeId,
                customerName: o.customerName,
                customerPhone: o.customerPhone,
                customerEmail: o.customerEmail,
                shippingAddress: o.shippingAddress,
                ...(o.shippingAddressSnapshot ? { shippingAddressSnapshot: o.shippingAddressSnapshot } : {}),
                // the source's figures, validated to be consistent, never recomputed from Bikubuy prices
                subtotal: roundMoney(o.totals.subtotal),
                discountAmount: roundMoney(o.totals.discountAmount),
                deliveryCharge: roundMoney(o.totals.deliveryCharge),
                platformFee: roundMoney(o.platformFee),
                total: roundMoney(o.totals.total),
                createdById: actorId,
                // ownership: a third-party buyer is never linked to a Bikubuy customer account
                customerId: null,
                sourcePlatform: o.sourcePlatform as any,
                sourceName: platform?.name ?? o.sourceName,
                sourceUrl: o.sourceUrl,
                ...(platform ? { platformId: platform.id, platformOrderId: o.externalOrderId } : {}),
                // Bikubuy state is never derived from the external words: always the neutral starting state
                status: OrderStatus.PENDING,
                paymentStatus: PaymentStatus.UNPAID,
                importSource: platform?.name ?? o.sourceName,
                externalOrderId: o.externalOrderId,
                externalStatus: o.externalStatus,
                externalPaymentStatus: o.externalPaymentStatus,
                importedAt: new Date(),
                ...buildOrderSnapshotFields({ channel: 'THIRD_PARTY', paymentMethod: o.paymentMethod }),
                items: { create: this.itemRows(o.lines, variations) },
              },
              select: { id: true },
            });
          } catch (err) {
            if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
              if (isPlatformIdentityConflict(err)) {
                // a concurrent request created the same external order between the check above and the insert
                throw new DuplicateThirdPartyOrderError('(concurrent request)');
              }
              throw new OrderNumberCollisionError('order number collision', allocated.orderNumber, allocated.source === 'GENERATED');
            }
            throw err;
          }
          // DELIBERATELY ABSENT (third-party orders are stock-neutral): no inventory update, no StockLedger row, no coupon
          // claim, no Payment row, no e-mail job.
          await recordOrderEvent(tx as any, {
            orderId: created.id,
            orderNumber: allocated.orderNumber,
            type: 'IMPORTED',
            actorType: 'ADMIN',
            actorId,
            channel: 'THIRD_PARTY',
            toStatus: OrderStatus.PENDING,
            toPaymentStatus: PaymentStatus.UNPAID,
            metadata: { source: o.sourceName, stock: 'NEUTRAL_IMPORTED' },
            dedupeKey: `third-party:${created.id}:created`,
          });
          return created.id;
        });
      } catch (err) {
        if (err instanceof OrderNumberCollisionError && err.retryable && attempt < 3) continue;
        if (err instanceof OrderNumberCollisionError) {
          throw new ConflictException(err.retryable ? 'Could not allocate a free order number, please try again' : `Order number "${err.orderNumber}" is already used by another order`);
        }
        throw err;
      }
    }
  }

  // ------------------------------------------------------------------------------------------ legacy /orders/:id routes

  /**
   * Legacy `PATCH /orders/:id` (details). A website order keeps the exact existing behaviour. A third-party order is
   * routed through the third-party rules (immutable fields, validation, row lock, history), so the legacy URL cannot be
   * used to sidestep them. Same permission (orders.update), same four detail fields.
   */
  async updateDetailsAnyKind(id: string, dto: UpdateOrderDto, actorId: string) {
    const order = await this.orders.findOne(id);
    if (classifyOrderKind(order as any) === 'THIRD_PARTY') return this.updateThirdParty(order.id, dto as UpdateThirdPartyOrderDto, actorId);
    return this.orders.update(id, dto, actorId);
  }

  /** Legacy `PATCH /orders/:id/items`: third-party items are edited only through /orders/third-party/:id (stock-neutral rules). */
  async assertLegacyItemsEditAllowed(id: string) {
    const order = await this.orders.findOne(id);
    if (classifyOrderKind(order as any) === 'THIRD_PARTY') {
      throw new BadRequestException(`Order ${order.orderNumber} is a third-party order; edit its items with PATCH /orders/third-party/${order.id}.`);
    }
  }

  // ------------------------------------------------------------------------------------------ third-party update

  /**
   * `extras` (11EK, used by the unified edit): `platformRequest` = a requested platform move / conversion to Website,
   * judged AGAIN under the row lock by decidePlatformChange; `platformFee` = a new customer-paid platform fee. Both are
   * applied in the SAME transaction as the detail / item edits, so a conversion that fails (for example not enough stock)
   * rolls the whole edit back.
   */
  async updateThirdParty(id: string, dto: UpdateThirdPartyOrderDto, actorId: string, extras: { platformRequest?: PlatformRequest; platformFee?: number } = {}) {
    await this.requirePermission(actorId, 'orders.update', 'Editing an order requires the "orders.update" permission.');
    const present = immutableFieldsPresent(dto as any);
    if (present.length) throw new BadRequestException(`These fields cannot be changed on a third-party order: ${present.join(', ')}`);
    const pre = await this.getOrderOfKind(id, 'THIRD_PARTY');
    await assertNotHistoricalOrder(pre as any, this.prisma as any); // PHASE 08A: historical imported orders are read-only (every third-party edit / bulk edit passes here)
    const body = dto as any;

    const problems = validateThirdPartyPatchFields(body);
    if (problems.length) throw new BadRequestException(problems);

    const touched = pricingFieldsTouched(body);
    if (extras.platformFee !== undefined) touched.push('platformFee');
    // 11EK: a channel change sent through the legacy routes (PATCH /orders/third-party/:id, bulk edit) is a platform change too:
    // it follows the same platform rules as the unified edit (decidePlatformChange, judged again under the row lock).
    const platformReq: PlatformRequest | undefined =
      extras.platformRequest ?? (body.sourcePlatform !== undefined && body.sourcePlatform !== null ? { sourcePlatform: body.sourcePlatform } : undefined);
    const platformAsked = !!platformReq && (platformReq.sourcePlatform != null || platformReq.sourceName != null);
    if (touched.length) {
      await this.requirePermission(actorId, 'orders.edit_pricing', 'Changing items, prices, discount or delivery charge requires the "orders.edit_pricing" permission.');
    }
    if (body.paymentMethod !== undefined && String(body.paymentMethod).trim() !== String(pre.paymentMethodSnapshot ?? '')) {
      if (!(await this.orders.isSuperAdminActor(actorId))) throw new ForbiddenException('Only a Super Admin can change the payment method.');
    }

    // detail fields (names only are ever recorded, never the values)
    const detail: Record<string, unknown> = {};
    for (const k of ['customerName', 'customerPhone', 'customerEmail', 'shippingAddress', 'sourceUrl', 'externalStatus', 'externalPaymentStatus'] as const) {
      if (body[k] !== undefined) detail[k] = typeof body[k] === 'string' ? body[k].trim() : body[k];
    }
    if (body.paymentMethod !== undefined) detail.paymentMethodSnapshot = String(body.paymentMethod).trim().slice(0, 40) || null;
    if (body.shippingAddressSnapshot !== undefined) {
      const snap = buildAddressSnapshot(body.shippingAddressSnapshot);
      detail.shippingAddressSnapshot = snap ?? Prisma.DbNull;
    }
    const moneyTouched = touched.length > 0;
    if (body.total !== undefined && !moneyTouched) {
      throw new BadRequestException('total is only a cross-check and can only be sent together with items, discountAmount or deliveryCharge');
    }
    const detailChanged = (cur: any, k: string) =>
      k === 'shippingAddressSnapshot' ? !sameJson(buildAddressSnapshot(body.shippingAddressSnapshot), cur?.[k]) : detail[k] !== cur?.[k];
    // cheap pre-check on the unlocked read (fast 400); it is evaluated AGAIN under the row lock below
    if (!Object.keys(detail).some((k) => detailChanged(pre, k)) && !moneyTouched && !platformAsked) throw new BadRequestException('Nothing to update');

    let changedDetailNames: string[] = [];
    // 00G: set only by an edit made possible by the Super Admin override window; copied into the audit entry below.
    let overrideAuditFlags: Record<string, true> = {};
    let convertedVariationIds: string[] = [];
    const result = await this.prisma.$transaction(async (tx) => {
      // PESSIMISTIC ROW LOCK: SELECT ... FOR UPDATE blocks every other writer of this row (another edit, a status change,
      // a payment-status change - their UPDATEs wait for this transaction) until commit/rollback. Everything below is
      // read AFTER the lock, so every precondition (kind, deleted, status, invoice, payments, what actually changed) is
      // judged on the committed latest state, never on the stale read taken before the transaction.
      const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM orders WHERE id = ${pre.id} FOR UPDATE`;
      if (lockedRows.length === 0) throw new NotFoundException(`Order ${pre.orderNumber} no longer exists.`);
      const current: any = await tx.order.findUniqueOrThrow({ where: { id: pre.id }, include: { items: true, payments: true, invoice: true } });
      if (current.deletedAt) throw new ConflictException(`Order ${current.orderNumber} was deleted by another request.`);
      if (classifyOrderKind(current) !== 'THIRD_PARTY') throw new NotFoundException(orderKindMismatchMessage('WEBSITE', 'THIRD_PARTY'));
      if (body.expectedUpdatedAt !== undefined && new Date(body.expectedUpdatedAt).getTime() !== new Date(current.updatedAt).getTime()) {
        throw new ConflictException(`Order ${current.orderNumber} was changed by another request - please refresh and try again.`);
      }
      const changedDetail = Object.keys(detail).filter((k) => detailChanged(current, k));
      const paymentMethodChanged = changedDetail.includes('paymentMethodSnapshot');
      // 11EK: the platform request is judged on the LOCKED, latest state (status, payments, invoice may have changed).
      const verdict = platformAsked
        ? decidePlatformChange(
            {
              kind: 'THIRD_PARTY', status: current.status, paymentStatus: current.paymentStatus, hasInvoice: !!current.invoice,
              paymentCount: (current.payments ?? []).length, deleted: !!current.deletedAt, offloaded: !!current.offloadedAt,
              sourcePlatform: current.sourcePlatform, sourceName: current.sourceName, externalOrderId: current.externalOrderId,
            },
            platformReq!,
          )
        : null;
      if (verdict && verdict.problems.length) {
        throw new BadRequestException({ code: verdict.code, message: verdict.problems[0], problems: verdict.problems });
      }
      const decision = verdict?.decision ?? { action: 'NONE' as const };
      if (!changedDetail.length && !moneyTouched && decision.action === 'NONE') throw new BadRequestException('Nothing to update');

      changedDetailNames = changedDetail;
      const data: Record<string, unknown> = {};
      for (const k of changedDetail) data[k] = detail[k];

      if (paymentMethodChanged && (current.feeKind === FEE_KIND_COD || codFeeApplies(String(detail.paymentMethodSnapshot ?? '')))) {
        const nextMethod = String(detail.paymentMethodSnapshot ?? '');
        if (codFeeApplies(nextMethod) && !codFeeApplies(String(current.paymentMethodSnapshot ?? ''))) {
          const snapshot = current.shippingAddressSnapshot as Record<string, unknown> | null;
          if (!classifyCodDeliveryCategory({ divisionId: snapshot?.divisionId as string, districtId: snapshot?.districtId as string, thanaId: snapshot?.thanaId as string })) {
            throw new BadRequestException('A valid structured delivery location is required before switching this order to COD.');
          }
        }
        const feeSnapshot = paymentMethodFeeSnapshot({
          paymentMethod: nextMethod,
          subtotal: Number(current.subtotal),
          discountAmount: Number(current.discountAmount),
          deliveryCharge: Number(current.deliveryCharge),
        });
        Object.assign(data, feeSnapshot);
      }

      let linesChanged = false;
      let overrideEdit = false;
      let before: any[] = [];
      let after: any[] = [];
      if (moneyTouched) {
        // 00G: judged on the locked, latest state; only a Super Admin inside the override window may edit past an issued invoice.
        const superAdminOverrideWindow = await this.orders.superAdminEditWindowOpen(actorId, current.id, tx);
        overrideEdit = superAdminOverrideWindow;
        if (superAdminOverrideWindow) overrideAuditFlags = { superAdminOverrideEdit: true, ...(current.invoice ? { invoiceKeptUnchanged: true } : {}) };
        const blocker = thirdPartyMoneyEditBlocker(
          {
            status: current.status,
            paymentStatus: current.paymentStatus,
            hasInvoice: !!current.invoice,
            paymentCount: (current.payments ?? []).length,
          },
          { superAdminOverrideWindow },
        );
        if (blocker) throw new BadRequestException(blocker);

        let rows: Array<{ quantity: number; unitPrice: number }>;
        if (body.items !== undefined) {
          const normalized = (body.items as any[]).map((l) => ({
            productVariationId: l.productVariationId ?? null,
            sku: l.sku ?? null,
            quantity: l.quantity,
            unitPrice: l.unitPrice,
          }));
          const variations = await this.resolveLines(tx, normalized);
          const newRows = this.itemRows(normalized, variations);
          before = current.items.map((i: any) => ({ productId: i.productId, productVariationId: i.productVariationId, quantity: i.quantity, name: i.productNameSnapshot }));
          after = newRows.map((i) => ({ productId: i.productId, productVariationId: i.productVariationId, quantity: i.quantity, name: i.productNameSnapshot }));
          await tx.orderItem.deleteMany({ where: { orderId: current.id } });
          await tx.orderItem.createMany({ data: newRows.map((r) => ({ ...r, orderId: current.id })) });
          rows = normalized.map((l) => ({ quantity: l.quantity, unitPrice: l.unitPrice }));
          linesChanged = true;
        } else {
          rows = current.items.map((i: any) => ({ quantity: i.quantity, unitPrice: Number(i.unitPrice) }));
        }
        const r = computeTotals(
          rows,
          body.discountAmount !== undefined ? body.discountAmount : Number(current.discountAmount),
          body.deliveryCharge !== undefined ? body.deliveryCharge : Number(current.deliveryCharge),
          body.total,
          extras.platformFee !== undefined ? extras.platformFee : Number(current.platformFee ?? 0), // 11EF: carried forward unless 11EK edits it
        );
        if (!r.totals) throw new BadRequestException(r.problems);
        data.subtotal = roundMoney(r.totals.subtotal);
        data.discountAmount = roundMoney(r.totals.discountAmount);
        data.deliveryCharge = roundMoney(r.totals.deliveryCharge);
        data.total = roundMoney(r.totals.total);
        if (extras.platformFee !== undefined) data.platformFee = roundMoney(extras.platformFee);
      }

      // ---- 11EK platform move / conversion (same transaction, same row lock)
      let platformMeta: Record<string, unknown> | null = null;
      let stockMoves: Array<{ variationId: string; delta: number; ledger: string }> = [];
      if (decision.action === 'RETARGET') {
        if (decision.identityChanged) {
          const platform = await ensureOrderPlatform(tx, decision.sourceName);
          if (!platform) throw new BadRequestException('The platform name is not usable');
          const dupe = await findPlatformDuplicate(tx, platform, current.externalOrderId);
          if (dupe) throw new ConflictException({ code: 'DUPLICATE_EXTERNAL_ORDER', message: `${platform.name} already has order ${dupe.orderNumber} with this platform order id` });
          data.platformId = platform.id;
          data.platformOrderId = current.externalOrderId;
          data.importSource = platform.name;
          data.sourceName = platform.name;
        }
        data.sourcePlatform = decision.sourcePlatform;
        platformMeta = { change: 'RETARGET', from: { channel: current.sourcePlatform ?? null, name: current.sourceName ?? null }, to: { channel: decision.sourcePlatform, name: decision.sourceName } };
      } else if (decision.action === 'CONVERT_TO_WEBSITE') {
        // The order starts HOLDING Bikubuy stock: deduct the FINAL lines (after this edit) atomically; short stock aborts everything.
        const finalLines = linesChanged ? after : current.items.map((i: any) => ({ productId: i.productId, productVariationId: i.productVariationId, quantity: i.quantity, name: i.productNameSnapshot }));
        const names: Record<string, string> = {};
        for (const l of finalLines) if (l.productVariationId) names[l.productVariationId] = l.name;
        const plan = planOrderStockDelta([], finalLines.map((l: any) => ({ productVariationId: l.productVariationId, quantity: l.quantity })), { stockNeutral: false });
        let applied;
        try {
          applied = await applyOrderStockMoves(tx as any, plan, {
            orderId: current.id,
            operationKey: `convert:${current.id}`,
            reason: `Order ${current.orderNumber} converted to a website order`,
            names,
            createdById: actorId,
          });
        } catch (err) {
          if (err instanceof InsufficientStockError) throw new BadRequestException({ code: 'INSUFFICIENT_STOCK', message: `Cannot convert to a website order: ${err.message}` });
          throw err;
        }
        stockMoves = applied.filter((m) => !m.skipped).map((m) => ({ variationId: m.variationId, delta: m.delta, ledger: m.ledgerType }));
        convertedVariationIds = stockMoves.map((m) => m.variationId);
        Object.assign(data, {
          importSource: null, platformId: null, platformOrderId: null, creationChannel: 'ADMIN',
          sourcePlatform: 'BIKUBUY', sourceName: null, sourceUrl: null,
        });
        platformMeta = { change: 'CONVERT_TO_WEBSITE', from: { channel: current.sourcePlatform ?? null, name: current.sourceName ?? null, platformOrderId: current.externalOrderId ?? null } };
      }

      await tx.order.update({ where: { id: current.id }, data: data as any });

      // ORDER HISTORY (existing 11CB recorder, same transaction): field NAMES and quantities only, never customer values
      if (changedDetail.length) {
        await recordOrderEvent(tx as any, {
          orderId: current.id,
          orderNumber: current.orderNumber,
          type: 'DETAILS_EDITED',
          ...staffActor(actorId),
          channel: (current as any).creationChannel ?? null,
          metadata: { fields: [...changedDetail].sort(), fieldChanges: diffFields(current as any, data as any, DETAIL_FIELDS) },
        });
      }
      if (platformMeta) {
        await recordOrderEvent(tx as any, {
          orderId: current.id,
          orderNumber: current.orderNumber,
          type: 'DETAILS_EDITED',
          ...staffActor(actorId),
          channel: (current as any).creationChannel ?? null,
          metadata: { fields: ['platform'], platformChange: platformMeta, ...(stockMoves.length ? { stockMoves } : {}) },
        });
      }
      if (moneyTouched) {
        await recordOrderEvent(tx as any, {
          orderId: current.id,
          orderNumber: current.orderNumber,
          type: 'ITEMS_EDITED',
          ...staffActor(actorId),
          metadata: {
            fields: touched,
            ...(linesChanged ? { changes: diffOrderLines(before, after) } : {}),
            totals: { before: pickMoney(current), after: pickMoney(data) },
            total: String(data.total),
            stock: decision.action === 'CONVERT_TO_WEBSITE' ? 'CONVERTED_TO_WEBSITE' : 'NEUTRAL_IMPORTED',
            // 00G: made possible by the Super Admin override window (an issued invoice, if any, was not changed)
            ...(overrideEdit ? { superAdminOverrideEdit: true, ...(current.invoice ? { invoiceKeptUnchanged: true } : {}) } : {}),
          },
        });
      }
      return current.id as string;
    });

    await this.audit({
      actorId,
      action: 'order.third_party_update',
      entityId: result,
      after: { fields: [...changedDetailNames, ...touched, ...(platformAsked ? ['platform'] : [])].sort(), ...overrideAuditFlags },
    });
    if (convertedVariationIds.length) await this.orders.refreshProductsAfterStockChange(convertedVariationIds);
    return this.orders.findOne(result);
  }
}
