import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { PermissionsService } from '../../rbac/permissions.service';
import { AuditLogService } from '../../rbac/audit-log.service';
import { OrdersService } from '../orders.service';
import { resolveOrderIdentity } from '../platform/order-platform.util';
import { paymentMethodLabel } from '../../print/print-data.util';
import { parseOrderListFilter, OrderListFilterError } from '../order-list-filter.util';
import {
  PdfExportGuard, buildOptions, checkPdfExport, runPdfExport, toMinor,
} from './order-pdf-export.core';
import type { PdfExportDeps, PdfExportRequest, PdfOrder, PdfSort } from './order-pdf-export.core';
import { PdfExportError } from './order-pdf-export.errors';
import { renderOrdersPdf } from './order-pdf-export.pdfkit';

const CHUNK = 200;
/** One guard per process: single flight per user + selection and a cap on heavy exports running at once. */
const GUARD = new PdfExportGuard(Number(process.env.ORDER_PDF_EXPORT_MAX_CONCURRENT) || 3);

/** Nest adapter: supplies the database, permissions and renderer to the pure orchestration in order-pdf-export.core.ts. */
@Injectable()
export class OrderPdfExportService {
  private readonly logger = new Logger(OrderPdfExportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly orders: OrdersService,
    private readonly auditLog: AuditLogService,
  ) {}

  /** Layouts, columns (internal ones only for a caller who may export them), papers and limits for the dialog. */
  async options(actorId: string | null) {
    const internal = !!actorId && (await this.permissions.userHasAnyPermission(actorId, ['orders.export_internal']));
    return buildOptions({ internal });
  }

  check(req: PdfExportRequest, actorId: string | null) {
    return this.wrap(() => checkPdfExport(req, { actorId, guard: GUARD }, this.deps(actorId)));
  }

  export(req: PdfExportRequest, actorId: string | null, opts: { preview?: boolean } = {}) {
    return this.wrap(async () => {
      const r = await runPdfExport(req, { actorId, guard: GUARD }, this.deps(actorId), opts);
      this.logger.log(`order pdf export ${r.summary.layout} ${r.summary.mode} requested=${r.summary.requested} included=${r.summary.included} skipped=${r.summary.skipped} by=${actorId ?? 'unknown'}${opts.preview ? ' (preview)' : ''}`);
      return r;
    });
  }

  /** PdfExportError -> the matching HTTP error, carrying code + details (problem list, counts) in the body. */
  private async wrap<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof PdfExportError) {
        const body = { statusCode: err.status, code: err.code, message: err.message, ...err.details };
        if (err.status === 403) throw new ForbiddenException(body);
        if (err.status === 409) throw new ConflictException(body);
        if (err.status === 400) throw new BadRequestException(body);
        throw new HttpException(body, err.status);
      }
      throw err;
    }
  }

  private deps(actorId: string | null): PdfExportDeps {
    return {
      hasPermission: async (key) => !!actorId && (await this.permissions.userHasAnyPermission(actorId, [key])),
      findIdsByFilter: (filter, sort, cap) => this.findIdsByFilter(filter, sort, cap),
      sortIds: (ids, sort) => this.orders.sortIdsForExport(ids, sort),
      loadOrders: (ids, need) => this.loadOrders(ids, need),
      render: (model) => renderOrdersPdf(model),
      audit: async (entry) => {
        try {
          await this.auditLog.record(entry as any);
        } catch (err) {
          this.logger.error(`order pdf export audit write failed: ${err instanceof Error ? err.name : 'error'}`);
        }
      },
      actorName: async () => {
        if (!actorId) return null;
        const u = await this.prisma.user.findUnique({ where: { id: actorId }, select: { name: true } });
        return u?.name ?? null;
      },
      now: () => new Date(),
    };
  }

  // ------------------------------------------------------------------------------------------------ selection by filter
  /** The All Orders filters -> OrdersService.findIdsForExport -> buildListWhere: the very where the list uses, un-paged. */
  private async findIdsByFilter(filter: Record<string, unknown>, sort: PdfSort, cap: number): Promise<{ ids: string[]; total: number }> {
    let params;
    try {
      params = parseOrderListFilter(filter);
    } catch (err) {
      if (err instanceof OrderListFilterError) throw new PdfExportError(400, 'BAD_FILTER', err.message);
      throw err;
    }
    try {
      return await this.orders.findIdsForExport({ ...(params as any), sortBy: sort.sortBy, sortOrder: sort.sortOrder }, cap);
    } catch (err) {
      if (err instanceof BadRequestException) {
        const msg = String((err.getResponse() as any)?.message ?? err.message);
        throw new PdfExportError(400, /^Invalid /.test(msg) ? 'BAD_FILTER' : 'TOO_MANY', msg);
      }
      throw err;
    }
  }

  // ------------------------------------------------------------------------------------------------ loading
  /**
   * Loads the orders in chunks, selecting ONLY what the chosen columns need. Customer contact data is not read unless a customer
   * column was chosen, and internal data (cost price, creator, origin, source link) is read only when the caller holds
   * orders.export_internal AND chose an internal column: whatever happens later in the pipeline, it cannot leak what was never loaded.
   */
  private async loadOrders(ids: string[], need: { columns: string[]; internal: boolean }): Promise<PdfOrder[]> {
    const keys = new Set(need.columns);
    const has = (...k: string[]) => k.some((x) => keys.has(x));
    const internalOrder = need.internal && has('createdBy', 'creationChannel', 'originLocation', 'sourceUrl');
    const internalItem = need.internal && has('itemCostPrice', 'itemMargin');
    const select: Record<string, unknown> = {
      id: true, orderNumber: true, createdAt: true, status: true, paymentStatus: true, deletedAt: true, offloadedAt: true,
      subtotal: true, discountAmount: true, deliveryCharge: true, platformFee: true, total: true,
      items: {
        select: {
          productNameSnapshot: true, skuSnapshot: true, variationLabelSnapshot: true, quantity: true, unitPrice: true, lineTotal: true,
          productVariation: { select: { sku: true } },
          ...(internalItem ? { purchasePriceSnapshot: true } : {}),
        },
        orderBy: { id: 'asc' },
      },
    };
    if (has('platform', 'platformOrderId')) Object.assign(select, { importSource: true, platformId: true, platformOrderId: true, creationChannel: true, sourceName: true, externalOrderId: true, externalOrderNumber: true });
    if (has('customerName')) select.customerName = true;
    if (has('customerPhone')) select.customerPhone = true;
    if (has('customerEmail')) select.customerEmail = true;
    if (has('address')) select.shippingAddress = true;
    if (has('paymentMethod')) Object.assign(select, { payments: { select: { gateway: true, status: true } }, paymentMethodSnapshot: true });
    if (has('deliveryZone')) select.deliveryZoneNameSnapshot = true;
    if (has('courier')) select.courierName = true;
    if (has('trackingNumber')) select.trackingNumber = true;
    if (internalOrder) Object.assign(select, { createdBy: { select: { name: true } }, creationChannel: true, originCity: true, originRegion: true, originCountry: true, sourceUrl: true });

    const out: PdfOrder[] = [];
    for (let i = 0; i < ids.length; i += CHUNK) {
      const rows = (await this.prisma.order.findMany({ where: { id: { in: ids.slice(i, i + CHUNK) } }, select: select as any })) as any[];
      for (const o of rows) out.push(this.toPdfOrder(o, internalOrder, internalItem));
    }
    return out;
  }

  private toPdfOrder(o: any, internalOrder: boolean, internalItem: boolean): PdfOrder {
    const identity = o.platformId !== undefined ? resolveOrderIdentity(o) : null;
    const method = o.payments ? paymentMethodLabel(o.payments) : null;
    return {
      id: o.id,
      orderNumber: o.orderNumber,
      createdAt: o.createdAt,
      platform: identity?.platformName ?? '',
      platformOrderId: identity?.platformOrderId ?? null,
      status: o.status,
      paymentStatus: o.paymentStatus,
      paymentMethod: method ?? (o.paymentMethodSnapshot ? String(o.paymentMethodSnapshot) : null),
      customerName: o.customerName ?? '',
      customerPhone: o.customerPhone ?? '',
      customerEmail: o.customerEmail ?? null,
      address: o.shippingAddress ?? '',
      deliveryZone: o.deliveryZoneNameSnapshot ?? null,
      courier: o.courierName ?? null,
      trackingNumber: o.trackingNumber ?? null,
      subtotalMinor: toMinor(o.subtotal),
      discountMinor: toMinor(o.discountAmount),
      deliveryChargeMinor: toMinor(o.deliveryCharge),
      platformFeeMinor: toMinor(o.platformFee),
      totalMinor: toMinor(o.total),
      createdBy: internalOrder ? o.createdBy?.name ?? null : null,
      creationChannel: internalOrder ? o.creationChannel ?? null : null,
      originLocation: internalOrder ? [o.originCity, o.originRegion, o.originCountry].filter(Boolean).join(', ') || null : null,
      sourceUrl: internalOrder ? o.sourceUrl ?? null : null,
      deletedAt: o.deletedAt ?? null,
      offloadedAt: o.offloadedAt ?? null,
      items: (o.items ?? []).map((i: any) => ({
        productName: i.productNameSnapshot,
        sku: i.skuSnapshot ?? i.productVariation?.sku ?? null,
        variation: i.variationLabelSnapshot ?? null,
        quantity: Number(i.quantity) || 0,
        unitPriceMinor: toMinor(i.unitPrice),
        lineTotalMinor: toMinor(i.lineTotal),
        costMinor: internalItem && i.purchasePriceSnapshot !== null && i.purchasePriceSnapshot !== undefined ? toMinor(i.purchasePriceSnapshot) : null,
      })),
    };
  }
}
