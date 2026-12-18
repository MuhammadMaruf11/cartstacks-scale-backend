import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger } from '@nestjs/common';
import { markFrozen } from '../invoice-frozen.util';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { PermissionsService } from '../../rbac/permissions.service';
import { AuditLogService } from '../../rbac/audit-log.service';
import { OrdersService } from '../../orders/orders.service';
import { ORDER_STATUS_VALUES, PAYMENT_STATUS_VALUES } from '../../orders/crud/order-crud.util';
import { InvoicesService } from '../invoices.service';
import { InvoiceDocumentService } from '../invoice-document.service';
import { buildInvoiceOrderBy, buildInvoiceWhere, normalizeInvoiceListQuery } from '../invoice-query.util';
import { PRINT_TEMPLATES, TemplateSelectionError, resolveTemplate } from '../../print/templates/print-templates.util';
import {
  Candidate, ExportDeps, ExportError, ExportGuard, ExportRequest, ExportSource, checkExport, runExport,
} from './invoice-export.core';

const CHUNK = 100;
const ORDER_CAND_SELECT = {
  id: true, orderNumber: true, status: true, deletedAt: true, offloadedAt: true, invoice: { select: { id: true, invoiceNumber: true } },
} as const;

/** One guard per process: single flight per user + selection and a cap on heavy exports. The database (unique orderId) is what protects invoice issuing across instances. */
const GUARD = new ExportGuard(Number(process.env.INVOICE_EXPORT_MAX_CONCURRENT) || 3);

/** Nest adapter: supplies the database / renderer to the pure orchestration in invoice-export.core.ts. */
@Injectable()
export class InvoiceExportService {
  private readonly logger = new Logger(InvoiceExportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly orders: OrdersService,
    private readonly invoices: InvoicesService,
    private readonly documents: InvoiceDocumentService,
    private readonly auditLog: AuditLogService,
  ) {}

  /** Invoice templates (and papers) a client may offer. */
  templates() {
    return PRINT_TEMPLATES.filter((t) => t.documentType === 'INVOICE').map((t) => ({
      id: t.id, label: t.label, description: t.description, papers: t.papers, defaultPaper: t.defaultPaper,
    }));
  }

  check(req: ExportRequest, actorId: string | null) {
    return this.wrap(() => checkExport(req, { actorId, guard: GUARD }, this.deps(actorId)));
  }

  export(req: ExportRequest, actorId: string | null, opts: { preview?: boolean } = {}) {
    return this.wrap(async () => {
      const result = await runExport(req, { actorId, guard: GUARD }, this.deps(actorId), opts);
      this.logger.log(
        `invoice export ${result.summary.source} ${result.summary.mode} ${result.summary.format} requested=${result.summary.requested} included=${result.summary.included} skipped=${result.summary.skipped} by=${actorId ?? 'unknown'}${opts.preview ? ' (preview)' : ''}`,
      );
      return result;
    });
  }

  /** ExportError -> the matching HTTP error, carrying code + details (problems list, counts) in the body. */
  private async wrap<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ExportError) {
        const body = { statusCode: err.status, code: err.code, message: err.message, ...err.details };
        if (err.status === 403) throw new ForbiddenException(body);
        if (err.status === 409) throw new ConflictException(body);
        if (err.status === 400) throw new BadRequestException(body);
        throw new HttpException(body, err.status);
      }
      throw err;
    }
  }

  private deps(actorId: string | null): ExportDeps {
    return {
      hasPermission: async (key) => !!actorId && (await this.permissions.userHasAnyPermission(actorId, [key])),
      findIdsByFilter: (source, filter, cap) => this.findIdsByFilter(source, filter, cap),
      loadCandidates: (source, ids) => this.loadCandidates(source, ids),
      issueInvoice: async (orderId) => {
        const { invoice, created } = await this.invoices.issueForOrderDetailed(orderId, { actorId, via: 'EXPORT' });
        return { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, created };
      },
      loadRecords: (ids) => this.invoices.findRecordsByIds(ids),
      resolveTemplate: (templateId, paper, custom) => {
        try {
          const r = resolveTemplate('INVOICE', { templateId, paper, customWidthMm: custom.w, customHeightMm: custom.h } as any);
          return r;
        } catch (err) {
          if (err instanceof TemplateSelectionError) throw new ExportError(400, 'BAD_TEMPLATE', err.message);
          throw err;
        }
      },
      renderCombined: (records, tpl) => this.documents.renderCombined(records, tpl as any),
      renderOne: (record, tpl) => this.documents.renderOne(record, tpl as any),
      recordPrint: async (rows) => {
        await this.prisma.orderPrintLog.createMany({
          data: rows.filter((r) => r.orderId).map((r) => ({ batchId: r.batchId, documentType: 'INVOICE' as const, orderId: r.orderId, orderNumber: r.orderNumber, printedById: actorId })),
        });
      },
      audit: async (entry) => {
        try {
          await this.auditLog.record(entry as any);
        } catch (err) {
          // best effort, like every other invoice audit: a missing audit row must not lose the user's export
          this.logger.error(`invoice export audit write failed: ${err instanceof Error ? err.name : 'error'}`);
        }
      },
      now: () => new Date(),
      uuid: () => randomUUID(),
    };
  }

  // ------------------------------------------------------------------------------------------------ selection by filter
  /** Public since 12CE: the bulk send resolves "all matching the filters" through the very same code. */
  async findIdsByFilter(source: ExportSource, f: Record<string, unknown>, cap: number): Promise<{ ids: string[]; total: number }> {
    if (source === 'ORDERS') {
      const s = (k: string) => (typeof f[k] === 'string' && (f[k] as string).trim() ? (f[k] as string).trim() : undefined);
      if (s('status') && !(ORDER_STATUS_VALUES as readonly string[]).includes(s('status') as string)) throw new ExportError(400, 'BAD_FILTER', 'Invalid status');
      if (s('paymentStatus') && !(PAYMENT_STATUS_VALUES as readonly string[]).includes(s('paymentStatus') as string)) throw new ExportError(400, 'BAD_FILTER', 'Invalid paymentStatus');
      const src = s('source');
      try {
        return await this.orders.findIdsForExport(
          {
            search: s('search'),
            status: s('status') as any,
            paymentStatus: s('paymentStatus') as any,
            paymentMethod: s('paymentMethod'),
            source: src === 'admin' || src === 'storefront' || src === 'imported' ? src : undefined,
            sourcePlatform: s('sourcePlatform') as any,
            platform: s('platform'),
            sku: s('sku'),
            dateFrom: s('dateFrom'),
            dateTo: s('dateTo'),
          },
          cap,
        );
      } catch (err) {
        if (err instanceof BadRequestException) throw new ExportError(400, 'TOO_MANY_OR_BAD_FILTER', String((err.getResponse() as any)?.message ?? err.message));
        throw err;
      }
    }
    // INVOICES: the very where / orderBy GET /invoices uses, without paging
    const q = normalizeInvoiceListQuery(f as any);
    const where = buildInvoiceWhere(q) as any;
    const total = await this.prisma.invoice.count({ where });
    if (total > cap) {
      throw new ExportError(400, 'TOO_MANY', `${total} invoices match these filters; one export holds at most ${cap}. Narrow the filters and try again.`);
    }
    const rows = await this.prisma.invoice.findMany({ where, select: { id: true }, orderBy: buildInvoiceOrderBy(q) as any, take: cap + 1 });
    if (rows.length > cap) throw new ExportError(400, 'TOO_MANY', `More than ${cap} invoices match these filters; narrow the filters and try again.`);
    return { ids: rows.map((r) => r.id), total: rows.length };
  }

  // ------------------------------------------------------------------------------------------------ candidates
  private async loadCandidates(source: ExportSource, ids: string[]): Promise<Candidate[]> {
    const out: Candidate[] = [];
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      if (source === 'ORDERS') {
        const rows = await this.prisma.order.findMany({ where: { id: { in: part } }, select: ORDER_CAND_SELECT });
        for (const o of rows as any[]) {
          out.push({
            id: o.id, orderId: o.id, orderNumber: o.orderNumber, status: o.status, deletedAt: o.deletedAt, offloadedAt: o.offloadedAt,
            invoiceId: o.invoice?.id ?? null, invoiceNumber: o.invoice?.invoiceNumber ?? null,
          });
        }
      } else {
        const rows = await this.prisma.invoice.findMany({
          where: { id: { in: part } },
          select: { id: true, invoiceNumber: true, orderId: true, order: { select: { orderNumber: true, status: true, deletedAt: true, offloadedAt: true } } },
        });
        for (const r of rows as any[]) {
          out.push({
            id: r.id, orderId: r.orderId, orderNumber: r.order?.orderNumber ?? null, status: r.order?.status ?? 'UNKNOWN', deletedAt: r.order?.deletedAt ?? null,
            offloadedAt: r.order?.offloadedAt ?? null, invoiceId: r.id, invoiceNumber: r.invoiceNumber,
          });
        }
      }
    }
    // 12CF-Final: offloaded orders with an invoice: is the invoice a frozen snapshot? (only then can it be reproduced)
    return markFrozen(this.prisma, out);
  }
}
