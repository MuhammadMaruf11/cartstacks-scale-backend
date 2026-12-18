/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditLogService } from '../rbac/audit-log.service';
import { Prisma } from '@prisma/client';
import { CreateInvoiceDto } from './dto/create-invoices.dto';
import { UpdateInvoiceDto } from './dto/update-invoices.dto';
import { renderInvoicePdf, renderInvoicesPdf } from './invoice-pdf.util';
import { uniqueOrderIds } from '../print/print-rules.util';
import { resolveOrderIdentity } from '../orders/platform/order-platform.util';
import {
  InvoiceSeller,
  getSeller,
  missingSellerFields,
} from '../../config/seller.config';
import {
  INVOICE_ISSUE_STATUSES,
  buildInvoiceSnapshot,
} from './invoice-snapshot.util';
import { InvoiceIssueExhaustedError, issueInvoiceOnce } from './invoice-issue.core';
import {
  InvoiceIssueVia,
  invoiceExportAudit,
  invoiceIssuedAudit,
  invoiceUpdatedAudit,
  invoiceDeleteRefusedAudit,
  invoicesBulkGeneratedAudit,
} from './invoice-audit.util';
import { buildInvoiceListRow, buildInvoiceView } from './invoice-view.util';
import type { InvoiceBusiness } from './invoice-business.util';
import { loadLogo } from './invoice-logo.util';
import type { LogoImage } from './invoice-logo.util';
import { loadInvoiceBusiness } from './invoice-business-loader';
import {
  buildEligibleOrderBy,
  buildEligibleOrdersWhere,
  buildInvoiceOrderBy,
  buildInvoiceWhere,
  normalizeEligibleListQuery,
  normalizeInvoiceListQuery,
  RawListQuery,
} from './invoice-query.util';
import { GENERATE_MAX_ORDERS, planGeneration } from './invoice-generate.util';

// P6.1: payments are loaded with the order (amount + status ONLY — never
// txnId / rawResponse) so the PDF can print a real Paid/Due figure. 12C-A: the gateway name (for "Paid by") and the shop
// name are loaded too; both are plain labels.
const ORDER_WITH_PAYMENTS = {
  items: true,
  payments: { select: { amount: true, status: true, gateway: true } },
  store: { select: { name: true } },
  // 12C-A-F1: the platform's display name (the invoice prints the platform and its own order reference)
  platform: { select: { name: true } },
} as const;

// 12C-A-F1: what the invoice LIST needs from each order (explicit select: no items, no txn ids / gateway payloads).
const LIST_ORDER_SELECT = {
  status: true,
  paymentStatus: true,
  orderNumber: true,
  externalOrderNumber: true,
  importSource: true,
  externalOrderId: true,
  sourceName: true,
  creationChannel: true,
  platformId: true,
  platformOrderId: true,
  customerName: true,
  customerPhone: true,
  customerEmail: true,
  shippingAddress: true,
  subtotal: true,
  discountAmount: true,
  deliveryCharge: true,
  platformFee: true,
  feeKind: true,
  total: true,
  paymentMethodSnapshot: true,
  couponCodeSnapshot: true,
  platform: { select: { name: true } },
  payments: { select: { amount: true, status: true, gateway: true } },
} as const;

export interface IssueContext {
  /** The admin / staff user who triggered the issue (null for the customer portal and for system paths). */
  actorId?: string | null;
  via?: InvoiceIssueVia;
}

// 12CF-Final: shown whenever an offloaded order's invoice has no frozen snapshot (see toView).
export const OFFLOADED_NO_SNAPSHOT_MESSAGE =
  'This order is offloaded and its invoice has no frozen snapshot, so the archived items are needed to draw it. Restore the order first.';
const DOWNLOAD_TOKEN_TTL_SECONDS = 60;
const DOWNLOAD_TOKEN_VERSION = 'v1';

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);
  // Shared seller block (see config/seller.config.ts).
  private readonly seller: InvoiceSeller = getSeller();

  constructor(
    private readonly prisma: PrismaService,
    // 12C-A-F3: optional so a bare `new InvoicesService(prisma)` (older specs, scripts) still works; audit is best-effort.
    private readonly auditLog?: AuditLogService,
  ) {
    const missing = missingSellerFields(this.seller);
    if (missing.length) {
      this.logger.warn(
        `Invoice seller details not configured (${missing.join(', ')}): those lines are omitted from invoices.`,
      );
    }
  }

  // Issues the invoice for an order that is confirmed (or beyond), at most
  // once per order. Used by the manual POST /invoices route and by the lazy
  // path for orders confirmed before invoices were issued at confirmation.
  // The normal path (order → CONFIRMED) issues inside the status-change
  // transaction in OrdersService, not here. Safe to call concurrently: the
  // unique orderId constraint decides, and the loser re-reads the winner's
  // invoice instead of failing.
  async issueForOrder(orderId: string, ctx: IssueContext = {}) {
    return (await this.issueForOrderDetailed(orderId, ctx)).invoice;
  }

  /** 12CC: issueForOrder() plus whether THIS call created the invoice (false = it already existed or a concurrent request won). */
  async issueForOrderDetailed(orderId: string, ctx: IssueContext = {}) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        coupon: { select: { code: true } },
        platform: { select: { name: true } },
        invoice: true,
      },
    });
    if (!order) throw new BadRequestException('Order not found');
    if (order.invoice) return { invoice: order.invoice, created: false };
    // 11ED-A: no NEW invoice is minted for a soft-deleted order (an existing one is still returned above, untouched).
    if (order.deletedAt) {
      throw new ConflictException('This order is deleted; an invoice cannot be issued for it. Restore the order first.');
    }
    if ((order as any).offloadedAt) {
      throw new ConflictException('This order is offloaded; an invoice cannot be issued for it. Restore the order first.');
    }
    if (!INVOICE_ISSUE_STATUSES.includes(order.status)) {
      throw new BadRequestException(
        'An invoice is issued once the order has been confirmed',
      );
    }
    // 12CF-Final: the seller / business identity is frozen into the snapshot NOW; later edits to the business settings never reach this invoice.
    const snapshot = buildInvoiceSnapshot(order as any, await this.resolveBusiness());
    // 12C-A-F3: ON CONFLICT DO NOTHING insert (see invoice-issue.core.ts). A concurrent request that issued the order's
    // invoice first is reused (created=false => no second invoice, no second audit row); a colliding NUMBER is redrawn.
    try {
      const { invoice, created } = await issueInvoiceOnce(this.prisma as any, {
        orderId: order.id,
        snapshot: snapshot as unknown as Prisma.InputJsonValue,
      });
      if (created) {
        await this.auditSafe(
          invoiceIssuedAudit({
            actorId: ctx.actorId ?? null,
            via: ctx.via ?? 'LAZY',
            invoice,
            orderNumber: order.orderNumber,
            total: (order as any).total,
          }),
        );
      }
      return { invoice, created };
    } catch (err) {
      if (err instanceof InvoiceIssueExhaustedError) {
        this.logger.error(err.message);
        throw new ConflictException('Could not issue the invoice, please retry');
      }
      throw err;
    }
  }

  async create(dto: CreateInvoiceDto, actorId: string | null = null) {
    const order = await this.prisma.order.findUnique({
      where: { id: dto.orderId },
      select: { id: true, invoice: { select: { id: true } } },
    });
    if (!order) throw new BadRequestException('Order not found');
    if (order.invoice)
      throw new ConflictException('An invoice already exists for this order');
    const invoice = await this.issueForOrder(dto.orderId, { actorId, via: 'ADMIN_UI' });
    if (!dto.pdfUrl) return invoice;
    const updated = await this.prisma.invoice.update({
      where: { id: invoice.id },
      data: { pdfUrl: dto.pdfUrl },
    });
    await this.auditSafe(
      invoiceUpdatedAudit({ actorId, invoice, beforePdfUrl: (invoice as any).pdfUrl ?? null, afterPdfUrl: dto.pdfUrl }),
    );
    return updated;
  }

  // 12C-A-F1: server-side search / filters / sorting / pagination (see invoice-query.util.ts). Every row is the SAME
  // InvoiceView the preview and the PDF use, cut down to table columns, so a list total / paid / due can never differ
  // from the invoice it opens. Sorting by amount / customer / payment status uses the order columns (an order with an
  // invoice cannot have its items edited, so they match the invoice; see order-crud rules).
  async findAll(raw?: RawListQuery) {
    const q = normalizeInvoiceListQuery(raw);
    const where = buildInvoiceWhere(q) as Prisma.InvoiceWhereInput;
    const [rows, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        select: {
          id: true,
          orderId: true,
          invoiceNumber: true,
          pdfUrl: true,
          snapshot: true,
          createdAt: true,
          order: { select: LIST_ORDER_SELECT },
        },
        orderBy: buildInvoiceOrderBy(q) as Prisma.InvoiceOrderByWithRelationInput[],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      this.prisma.invoice.count({ where }),
    ]);
    return {
      data: rows.map((r) => buildInvoiceListRow(r as any, this.seller)),
      meta: {
        total,
        page: q.page,
        limit: q.limit,
        totalPages: Math.ceil(total / q.limit),
        sortBy: q.sortBy,
        sortOrder: q.sortOrder,
      },
    };
  }

  // 12C-A-F1: orders that can be invoiced right now (invoice-issuing status, live, not offloaded, no invoice yet), with the
  // same server-side search / filters / sort / pagination.
  async findEligibleOrders(raw?: RawListQuery) {
    const q = normalizeEligibleListQuery(raw);
    const where = buildEligibleOrdersWhere(q) as Prisma.OrderWhereInput;
    const [rows, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        select: {
          id: true,
          orderNumber: true,
          createdAt: true,
          status: true,
          paymentStatus: true,
          customerName: true,
          customerPhone: true,
          total: true,
          importSource: true,
          externalOrderId: true,
          externalOrderNumber: true,
          sourceName: true,
          creationChannel: true,
          platformId: true,
          platformOrderId: true,
          platform: { select: { name: true } },
        },
        orderBy: buildEligibleOrderBy(q) as Prisma.OrderOrderByWithRelationInput[],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      this.prisma.order.count({ where }),
    ]);
    return {
      data: rows.map((o) => {
        const identity = resolveOrderIdentity(o);
        return {
          id: o.id,
          orderNumber: o.orderNumber,
          createdAt: o.createdAt,
          status: o.status,
          paymentStatus: o.paymentStatus,
          customerName: o.customerName,
          customerPhone: o.customerPhone,
          total: Number(o.total),
          platform: { name: o.platform?.name?.trim() || identity.platformName, orderId: identity.platformOrderId },
        };
      }),
      meta: { total, page: q.page, limit: q.limit, totalPages: Math.ceil(total / q.limit), sortBy: q.sortBy, sortOrder: q.sortOrder },
    };
  }

  // 12C-A-F1: issue invoices for the selected orders. Each order is judged by the shared rule (invoice-generate.util), then
  // issued through the SAME idempotent issueForOrder() the confirmation flow and the lazy path use, so the frozen snapshot is
  // identical whichever way an invoice came to exist. An order that already has an invoice is reported, never re-issued; one
  // order failing never stops the others. Nothing here touches an order, payment or stock row.
  async generateForOrders(orderIds: string[], actorId: string | null = null) {
    const ids = uniqueOrderIds(orderIds);
    if (!ids.length) throw new BadRequestException('Select at least one order');
    if (ids.length > GENERATE_MAX_ORDERS) {
      throw new BadRequestException(`You can generate at most ${GENERATE_MAX_ORDERS} invoices at a time`);
    }
    const orders = await this.prisma.order.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        deletedAt: true,
        offloadedAt: true,
        invoice: { select: { id: true, invoiceNumber: true } },
      },
    });
    const invoiceOf = new Map(orders.map((o) => [o.id, o.invoice]));
    const plan = planGeneration(
      ids,
      orders.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        deletedAt: o.deletedAt,
        offloadedAt: o.offloadedAt,
        hasInvoice: !!o.invoice,
      })),
    );

    type Result = {
      orderId: string;
      orderNumber: string | null;
      outcome: 'CREATED' | 'EXISTS' | 'SKIPPED' | 'FAILED';
      reason?: string;
      invoiceId?: string;
      invoiceNumber?: string;
    };
    const results: Result[] = [];
    for (const entry of plan) {
      const base = { orderId: entry.orderId, orderNumber: entry.orderNumber };
      if (entry.outcome === 'SKIP') {
        results.push({ ...base, outcome: 'SKIPPED', reason: entry.reason });
      } else if (entry.outcome === 'EXISTS') {
        const inv = invoiceOf.get(entry.orderId);
        results.push({ ...base, outcome: 'EXISTS', reason: entry.reason, invoiceId: inv?.id, invoiceNumber: inv?.invoiceNumber });
      } else {
        try {
          const inv = await this.issueForOrder(entry.orderId, { actorId, via: 'BULK_GENERATE' });
          results.push({ ...base, outcome: 'CREATED', invoiceId: inv.id, invoiceNumber: inv.invoiceNumber });
        } catch (err) {
          // a refusal from issueForOrder carries a user-safe message; anything else is logged and reported generically
          const safe = err instanceof BadRequestException || err instanceof ConflictException;
          if (!safe) this.logger.error(`Invoice generation failed for order ${entry.orderId}: ${(err as Error)?.message}`);
          results.push({
            ...base,
            outcome: 'FAILED',
            reason: safe ? (err as Error).message : 'Could not issue the invoice, please retry',
          });
        }
      }
    }
    const count = (o: Result['outcome']) => results.filter((r) => r.outcome === o).length;
    const summary = {
      requested: ids.length,
      created: count('CREATED'),
      existing: count('EXISTS'),
      skipped: count('SKIPPED'),
      failed: count('FAILED'),
    };
    // One summary row for the run (each created invoice already has its own 'invoice.issue' row from issueForOrder).
    await this.auditSafe(
      invoicesBulkGeneratedAudit({
        actorId,
        ...summary,
        createdInvoiceIds: results.filter((r) => r.outcome === 'CREATED' && r.invoiceId).map((r) => r.invoiceId as string),
      }),
    );
    return { ...summary, results };
  }

  async findOne(id: string) {
    const record = await this.prisma.invoice.findFirst({
      where: { OR: [{ id }, { invoiceNumber: id }, { orderId: id }] },
      include: { order: { include: ORDER_WITH_PAYMENTS } },
    });
    if (!record) throw new NotFoundException('Invoice not found');
    return record;
  }

  /**
   * 12CC: the full records (same include as findOne) for many invoice ids in ONE query, so a 500-invoice export is not 500 round
   * trips. Ids that do not exist are simply absent from the map; the export reports them instead of dropping them silently.
   */
  async findRecordsByIds(ids: string[]): Promise<Map<string, any>> {
    const out = new Map<string, any>();
    for (let i = 0; i < ids.length; i += 100) {
      const rows = await this.prisma.invoice.findMany({
        where: { id: { in: ids.slice(i, i + 100) } },
        include: { order: { include: ORDER_WITH_PAYMENTS } },
      });
      for (const r of rows) out.set(r.id, r);
    }
    return out;
  }

  // 12C-A-F1: the invoice record plus its InvoiceView - what the admin preview renders. The PDF is drawn from the very
  // same view (see render()), so the two cannot show different figures.
  async findOneWithView(id: string) {
    const record = await this.findOne(id);
    return { ...record, view: this.toView(record, await this.resolveBusiness()) };
  }

  async update(id: string, dto: UpdateInvoiceDto, actorId: string | null = null) {
    // P6: findOne() also resolves by invoiceNumber / orderId, but the write
    // used the raw argument as the primary key (-> 500 for those forms).
    const invoice = await this.findOne(id);
    // 11ED-A: the invoice of a soft-deleted order is frozen until the order is restored.
    if ((invoice as any).order?.deletedAt) {
      throw new ConflictException('This invoice belongs to a deleted order and cannot be changed. Restore the order first.');
    }
    // 12C-A-F3: the write is built from the ONE editable field, never `data: dto`, so nothing else (number, order, snapshot)
    // can reach the row even if a future DTO change or a bypassed validation pipe let extra keys through.
    const updated = await this.prisma.invoice.update({
      where: { id: invoice.id },
      data: { ...(dto.pdfUrl !== undefined ? { pdfUrl: dto.pdfUrl } : {}) },
    });
    if (dto.pdfUrl !== undefined && dto.pdfUrl !== (invoice as any).pdfUrl) {
      await this.auditSafe(
        invoiceUpdatedAudit({ actorId, invoice, beforePdfUrl: (invoice as any).pdfUrl ?? null, afterPdfUrl: dto.pdfUrl }),
      );
    }
    return updated;
  }

  // P6.1: an issued invoice is a legal/financial record (unique number, frozen
  // snapshot) and the service contract is that it is never deleted or
  // rewritten. This route used to delete it anyway; the next customer download
  // then silently minted a NEW invoice number from LIVE order data. There is no
  // "void" state in the schema, so the safe correction is to refuse. The route
  // is kept (no consumer in the frontend; existing contract) and answers 409.
  // Deleting a CANCELLED order still removes its invoice via the DB cascade —
  // that is an explicit, pre-existing rule of order deletion, not this route.
  async remove(id: string, actorId: string | null = null) {
    const invoice = await this.findOne(id); // 404 for unknown ids stays a 404
    // 12C-A-F3: a delete attempt on a permanent record is itself a sensitive event, so the refusal is audited.
    await this.auditSafe(invoiceDeleteRefusedAudit({ actorId, invoice }));
    throw new ConflictException(
      'Issued invoices cannot be deleted. They are permanent records; contact an administrator if an invoice was issued in error.',
    );
  }

  // Used by the customer account panel — verifies the invoice's order
  // actually belongs to the requesting customer (same ownership pattern as
  // orders.service.findMyOrder()), so another customer's invoice can never
  // be reached by guessing an orderId: a foreign or unknown id is a plain 404.
  //
  // Availability follows the ORDER LIFECYCLE: an invoice is issued when the
  // order is confirmed and stays available for the life of the order, even if
  // the order is later cancelled/returned (issued invoices are never deleted
  // or rewritten). A PENDING order has none. An order that was confirmed
  // before this behaviour shipped, and so has no invoice yet, gets its invoice
  // issued here on first access (idempotent).
  async findMyInvoiceByOrder(customerId: string, orderId: string) {
    const include = { order: { include: ORDER_WITH_PAYMENTS } } as const;
    let record = await this.prisma.invoice.findFirst({
      where: { orderId, order: { customerId, deletedAt: null } },
      include,
    });
    if (!record) {
      const order = await this.prisma.order.findFirst({
        where: { id: orderId, customerId, deletedAt: null },
        select: { id: true, status: true },
      });
      if (!order) throw new NotFoundException('Invoice not found');
      if (!INVOICE_ISSUE_STATUSES.includes(order.status)) {
        throw new NotFoundException(
          'Your invoice will be available once the order is confirmed',
        );
      }
      await this.issueForOrder(order.id, { actorId: null, via: 'CUSTOMER_PORTAL' });
      record = await this.prisma.invoice.findFirst({
        where: { orderId, order: { customerId, deletedAt: null } },
        include,
      });
      if (!record) throw new NotFoundException('Invoice not found');
    }
    return record;
  }

  // 12C-A-F3: audit is best-effort and never changes the outcome of the action it describes (same rule as the order audit
  // helpers): a failed audit write is logged by name only, the invoice work already succeeded.
  private async auditSafe(entry: Parameters<AuditLogService['record']>[0]) {
    if (!this.auditLog) return;
    try {
      await this.auditLog.record(entry);
    } catch (err) {
      this.logger.error(`invoice audit write failed for ${entry.action}: ${err instanceof Error ? err.name : 'error'}`);
    }
  }

  // 12C-A-F2: the business identity printed on the invoice. Read from the existing site_settings table (the admin's
  // `invoice_business` setting, then the env seller block, then Basic Information - see invoice-business.util.ts), per render,
  // so a saved change shows on the very next preview / PDF. Never throws: any failure falls back to the env seller block.
  async resolveBusiness(): Promise<InvoiceBusiness> {
    return loadInvoiceBusiness(this.prisma, this.seller, { warn: (m) => this.logger.warn(m) });
  }

  // Renders from the frozen snapshot when the invoice has one. Issued figures (items, totals, customer) are frozen; payment
  // state is deliberately LIVE (COD is collected after issue) and is summarised from the order's payment history - see
  // computeInvoicePaymentSummary. 12C-A-F1: all of that happens in buildInvoiceView(); the PDF just draws the view.
  // Shared by the single download and the bulk print, so a bulk invoice is byte-for-byte the same document as the single one.
  // 12CF-Final: an invoice with a frozen seller (SNAPSHOT) ignores `business`; a legacy one (no seller in its snapshot) uses it.
  // An offloaded order's items live in an archive package, so an invoice WITHOUT a frozen snapshot can no longer be reproduced:
  // refuse with the reason instead of drawing an invoice with no items.
  private toView(invoice: any, business: InvoiceBusiness) {
    const hasSnapshot = !!invoice?.snapshot && (invoice.snapshot as any).version === 1;
    if (!hasSnapshot && invoice?.order?.offloadedAt) {
      throw new ConflictException(OFFLOADED_NO_SNAPSHOT_MESSAGE);
    }
    return buildInvoiceView(invoice, business);
  }

  /** Logos for the seller identities of these views (each distinct logo fetched once, through the cached, size-capped loader). */
  private async logoResolver(views: Array<{ seller: { logoUrl?: string | null } | null }>): Promise<(v: { seller: { logoUrl?: string | null } | null }) => LogoImage | null> {
    const urls = [...new Set(views.map((v) => v.seller?.logoUrl).filter((u): u is string => !!u))];
    const loaded = new Map<string, LogoImage | null>();
    for (const u of urls) loaded.set(u, await loadLogo(u));
    return (v) => (v.seller?.logoUrl ? (loaded.get(v.seller.logoUrl) ?? null) : null);
  }

  private async render(invoice: any) {
    const business = await this.resolveBusiness();
    const view = this.toView(invoice, business);
    const logoFor = await this.logoResolver([view]);
    return renderInvoicePdf(view, { logo: logoFor(view) });
  }

  /** One PDF with every given invoice record (as returned by findOne), each on its own page. */
  async renderBatch(invoices: any[]) {
    const { views, logoFor } = await this.prepareBatch(invoices);
    return renderInvoicesPdf(views, { logoFor });
  }

  /** 12CB: the InvoiceViews + business logo + store name for a batch, so any invoice-type template renders the same data. */
  async prepareBatch(invoices: any[]) {
    const business = await this.resolveBusiness();
    const views = invoices.map((i) => this.toView(i, business));
    // `logo` (the CURRENT business logo) is only for the marketplace SUMMARY document, which is not an issued invoice;
    // every invoice page uses the logo frozen in its own snapshot (logoFor).
    const logo = await loadLogo(business.logoUrl);
    return { views, logo, logoFor: await this.logoResolver(views), storeName: (business as any).name ?? null };
  }

  async getPdfBuffer(id: string) {
    const invoice = await this.findOne(id);
    return this.render(invoice);
  }

  async getMyPdfBuffer(customerId: string, orderId: string) {
    const invoice = await this.findMyInvoiceByOrder(customerId, orderId);
    return this.render(invoice);
  }

  // Download managers and some browsers can retry a request, resume with
  // range requests, or otherwise re-issue a download independently of the
  // page's JS — and since this app authenticates via a custom
  // `Authorization` header (ExtractJwt.fromAuthHeaderAsBearerToken(), not
  // cookies — see JwtStrategy), any request issued outside the original
  // page context has no way to carry that header, so it fails
  // authentication in a way that can surface to the page as a CORS-looking
  // network error. This isn't specific to any one download manager — it's
  // true of anything that re-issues the HTTP request itself rather than
  // reading bytes the page's own XHR/fetch already received.
  //
  // A short-lived (60s) token scoped to exactly one invoice lets the
  // actual file GET (InvoiceDownloadController) authenticate purely from
  // the URL, so it works the same way for a normal browser download, IDM,
  // any other download manager, or a request retried/range-requested
  // multiple times within the window — see resolveDownloadToken, which is
  // deliberately reusable (not single-use) for exactly that reason. Minting
  // the token still requires passing through the exact same authorization
  // checks as the previous header-based download (findOne /
  // findMyInvoiceByOrder), so this doesn't change who can download what —
  // only how the final leg authenticates.
  async createDownloadToken(id: string, actorId: string | null = null) {
    const invoice = await this.findOne(id);
    // 12C-A-F3: the public token route carries no user, so the admin who MINTS the link is the one recorded.
    await this.auditSafe(invoiceExportAudit({ actorId, invoice, mode: 'TOKEN' }));
    return this.mintDownloadToken(invoice.id);
  }

  /** Admin / staff direct PDF download: the invoice record (for the file name) + the bytes, with the export audited. */
  async exportPdf(id: string, actorId: string | null = null) {
    const invoice = await this.findOne(id);
    const buffer = await this.render(invoice);
    await this.auditSafe(invoiceExportAudit({ actorId, invoice, mode: 'DIRECT' }));
    return { invoice, buffer };
  }

  async createMyDownloadToken(customerId: string, orderId: string) {
    const invoice = await this.findMyInvoiceByOrder(customerId, orderId);
    return this.mintDownloadToken(invoice.id);
  }

  // Stateless signed token (no Redis, no database row): `v1.<invoiceId>.<expiresAtUnixSeconds>.<signature>`.
  // The signature is HMAC-SHA256 over the version, invoice id and expiry with a key DERIVED from
  // JWT_ACCESS_SECRET under a dedicated label, so it can never be confused with (or used as) a JWT and
  // cannot be forged or extended without the server secret. It is bound to ONE invoice, expires after
  // 60 s and is reusable inside that window (retries / range requests / download managers). Minting
  // still requires the same authorization as the header-based download. Works during a Redis outage.
  private downloadKey(): Buffer {
    const secret = process.env.JWT_ACCESS_SECRET;
    if (!secret) throw new Error('JWT_ACCESS_SECRET is not configured');
    return createHmac('sha256', secret)
      .update('bikubuy:invoice-download-token:v1')
      .digest();
  }

  private signDownload(invoiceId: string, exp: number): string {
    return createHmac('sha256', this.downloadKey())
      .update(`${DOWNLOAD_TOKEN_VERSION}.${invoiceId}.${exp}`)
      .digest('base64url');
  }

  private mintDownloadToken(invoiceId: string) {
    const exp = Math.floor(Date.now() / 1000) + DOWNLOAD_TOKEN_TTL_SECONDS;
    const token = `${DOWNLOAD_TOKEN_VERSION}.${invoiceId}.${exp}.${this.signDownload(invoiceId, exp)}`;
    return { token, expiresIn: DOWNLOAD_TOKEN_TTL_SECONDS };
  }

  // Reusable within its window — deliberately NOT single-use (see above); the signed expiry is the
  // only thing that ends its validity.
  async resolveDownloadToken(token: string) {
    const expired = () =>
      new NotFoundException(
        'This download link has expired. Please try downloading again.',
      );
    const parts = token.split('.');
    if (parts.length !== 4 || parts[0] !== DOWNLOAD_TOKEN_VERSION)
      throw expired();
    const [, invoiceId, expRaw, sig] = parts;
    const exp = Number(expRaw);
    if (!Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000))
      throw expired();
    const want = Buffer.from(this.signDownload(invoiceId, exp));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got))
      throw expired();
    // The rendered file is kept for the life of THIS token so every request carrying it (retry, range,
    // resume, HEAD) sees identical bytes even if the live payment state changes meanwhile. Entries are
    // dropped at token expiry; the map is capped. If another instance serves a later request the bytes
    // can differ, which is why the controller also sends an ETag and honours If-Range.
    const cacheKey = `${invoiceId}:${exp}`;
    const hit = this.renderCache.get(cacheKey);
    if (hit && hit.exp * 1000 > Date.now()) return hit.value;
    const invoice = await this.findOne(invoiceId);
    const buffer = await this.render(invoice);
    const etag = `"${createHash('sha256').update(buffer).digest('hex').slice(0, 32)}"`;
    const value = { invoice, buffer, etag };
    const now = Date.now();
    for (const [k, v] of this.renderCache)
      if (v.exp * 1000 <= now) this.renderCache.delete(k);
    if (this.renderCache.size >= 50)
      this.renderCache.delete(this.renderCache.keys().next().value as string);
    this.renderCache.set(cacheKey, { exp, value });
    return value;
  }

  private readonly renderCache = new Map<
    string,
    { exp: number; value: { invoice: any; buffer: Buffer; etag: string } }
  >();
}
