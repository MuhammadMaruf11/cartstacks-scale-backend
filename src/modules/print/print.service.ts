import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { InvoicesService } from '../invoices/invoices.service';
import { markFrozen } from '../invoices/invoice-frozen.util';
import { InvoiceDocumentService } from '../invoices/invoice-document.service';
import { getSeller } from '../../config/seller.config';
import { computeInvoicePaymentSummary } from '../payments/payment-ledger.util';
import { isCode128Encodable } from './codes/code128.util';
import { qrFits } from './codes/qr.util';
import { PRINT_DOCUMENT_LABEL, PRINT_MAX_ORDERS, PrintDocumentType, classifyPrintable, isPrintDocumentType, uniqueOrderIds } from './print-rules.util';
import { buildLabelData, buildPickingList, paymentMethodLabel } from './print-data.util';
import { renderCourierLabelsPdf, renderPackingChecklistPdf } from './pdf/template-renderers';
import { loadProductImages } from './pdf/product-images.util';
import { PRINT_TEMPLATES, TemplateSelectionError, resolveTemplate } from './templates/print-templates.util';
import type { ResolvedTemplate, TemplateSelectionInput } from './templates/print-templates.util';

// PHASE 12C-A - one place that decides which orders can be printed as which document, renders the PDF from REAL database
// rows and records the print. Reuses InvoicesService (invoice snapshot / PDF) and the payment ledger rules; it does not
// duplicate either. Orders that cannot be printed are reported with a reason and never silently dropped.

export interface PrintCheckRow {
  id: string;
  orderNumber: string | null;
  printable: boolean;
  reason: string | null;
  /** how many times this document type has been printed for the order before now */
  printCount: number;
  lastPrintedAt: Date | null;
}

const ORDER_INCLUDE = {
  items: { select: { productNameSnapshot: true, skuSnapshot: true, variationLabelSnapshot: true, quantity: true, imageSnapshot: true, weightSnapshot: true } },
  platform: { select: { name: true } },
  payments: { select: { gateway: true, status: true, amount: true } },
  invoice: { select: { id: true } },
  store: { select: { name: true, phone: true, address: true } },
} as const;

/** 12C-A-F3: what the caller may do beyond printing. Defaults to allowed so direct service use (jobs, older specs) is unchanged; the controller always passes the real value. */
export interface PrintOptions {
  canIssueInvoices?: boolean;
  /** 12CB: template + paper chosen by the user (omitted = the document type's default) */
  template?: TemplateSelectionInput;
}

/** 12CB: a preview renders at most this many orders (a preview is for checking the layout, not for the whole batch). */
export const PREVIEW_MAX_ORDERS = 10;

@Injectable()
export class PrintService {
  private readonly logger = new Logger(PrintService.name);

  private readonly documents: InvoiceDocumentService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly invoices: InvoicesService,
    // 12CC: optional so `new PrintService(prisma, invoices)` (older specs) still works; Nest injects the shared instance.
    @Optional() documents?: InvoiceDocumentService,
  ) {
    this.documents = documents ?? new InvoiceDocumentService(invoices);
  }

  private validate(type: unknown, orderIds: unknown): { type: PrintDocumentType; ids: string[] } {
    if (!isPrintDocumentType(type)) throw new BadRequestException('Unknown document type');
    const ids = uniqueOrderIds(orderIds);
    if (ids.length === 0) throw new BadRequestException('Select at least one order');
    if (ids.length > PRINT_MAX_ORDERS) throw new BadRequestException(`At most ${PRINT_MAX_ORDERS} orders can be printed at once`);
    return { type, ids };
  }

  private async loadOrders(ids: string[]) {
    const rows = await this.prisma.order.findMany({ where: { id: { in: ids } }, include: ORDER_INCLUDE });
    // 12CF-Final: for an offloaded order that has an invoice, is that invoice a frozen snapshot? (see invoice-frozen.util.ts)
    const offloaded = rows.filter((o: any) => o.offloadedAt && o.invoice).map((o: any) => ({ offloadedAt: o.offloadedAt, invoiceId: o.invoice.id as string, invoiceFrozen: undefined as boolean | undefined, orderId: o.id as string }));
    await markFrozen(this.prisma, offloaded);
    const frozenByOrder = new Map(offloaded.map((o) => [o.orderId, o.invoiceFrozen]));
    const byId = new Map(rows.map((o) => [o.id, { ...o, invoiceFrozen: frozenByOrder.get(o.id) }]));
    return ids.map((id) => ({ id, order: byId.get(id) ?? null }));
  }

  private async history(type: PrintDocumentType, ids: string[]) {
    const groups = await this.prisma.orderPrintLog.groupBy({
      by: ['orderId'],
      where: { documentType: type, orderId: { in: ids } },
      _count: { _all: true },
      _max: { printedAt: true },
    });
    return new Map(groups.map((g) => [g.orderId, { count: g._count._all, last: g._max.printedAt ?? null }]));
  }

  private classify(
    type: PrintDocumentType,
    entries: Array<{ id: string; order: any | null }>,
    hist: Map<string, { count: number; last: Date | null }>,
    canIssueInvoices = true,
  ): PrintCheckRow[] {
    return entries.map(({ id, order }) => {
      const h = hist.get(id);
      const base = { id, orderNumber: order?.orderNumber ?? null, printCount: h?.count ?? 0, lastPrintedAt: h?.last ?? null };
      if (!order) return { ...base, printable: false, reason: 'Order not found' };
      const verdict = classifyPrintable(type, {
        status: order.status,
        deletedAt: order.deletedAt,
        offloadedAt: order.offloadedAt,
        hasInvoice: !!order.invoice,
        invoiceFrozen: order.invoiceFrozen,
      });
      if (!verdict.ok) return { ...base, printable: false, reason: verdict.reason };
      // 12C-A-F3: printing an invoice for an order that has none ISSUES it; that needs invoices.manage, not just invoices.print.
      if (type === 'INVOICE' && !order.invoice && !canIssueInvoices) {
        return { ...base, printable: false, reason: 'This order has no invoice yet and you do not have permission to issue one' };
      }
      return { ...base, printable: true, reason: null };
    });
  }

  /** Dry run: which of the selected orders can be printed as `documentType`, and why the others cannot. Writes nothing. */
  async check(documentType: unknown, orderIds: unknown, opts: PrintOptions = {}) {
    const { type, ids } = this.validate(documentType, orderIds);
    const entries = await this.loadOrders(ids);
    const rows = this.classify(type, entries, await this.history(type, ids), opts.canIssueInvoices ?? true);
    return {
      documentType: type,
      documentLabel: PRINT_DOCUMENT_LABEL[type],
      requested: ids.length,
      printableCount: rows.filter((r) => r.printable).length,
      rows,
    };
  }

  /** Renders the PDF for every printable selected order, records the print, and reports what was skipped. */
  async print(documentType: unknown, orderIds: unknown, actorId: string | null, opts: PrintOptions = {}) {
    const { type, ids } = this.validate(documentType, orderIds);
    const chosen = this.resolve(type, opts.template);
    const entries = await this.loadOrders(ids);
    const rows = this.classify(type, entries, new Map(), opts.canIssueInvoices ?? true);
    const okIds = new Set(rows.filter((r) => r.printable).map((r) => r.id));
    const skipped = rows.filter((r) => !r.printable).map((r) => ({ id: r.id, orderNumber: r.orderNumber, reason: r.reason }));
    const printable = entries.filter((e) => okIds.has(e.id)).map((e) => e.order);
    if (printable.length === 0) {
      throw new BadRequestException({
        message: `None of the selected orders can be printed as ${PRINT_DOCUMENT_LABEL[type].toLowerCase()}`,
        skipped,
      });
    }

    const now = new Date();
    const buffer = await this.renderDocument(type, chosen, printable, now, actorId, true);

    // Audit: logged only after the document was produced. If the log cannot be written the print fails (and can be retried)
    // rather than handing out a document with no record of it.
    const batchId = randomUUID();
    await this.prisma.orderPrintLog.createMany({
      data: printable.map((o: any) => ({ batchId, documentType: type, orderId: o.id, orderNumber: o.orderNumber, printedById: actorId })),
    });
    this.logger.log(`print ${type} template=${chosen.template.id} paper=${chosen.paper.id} batch=${batchId} orders=${printable.length} skipped=${skipped.length} by=${actorId ?? 'unknown'}`);

    return { buffer, filename: this.filename(type, printable, now, chosen), batchId, printedCount: printable.length, skipped, templateId: chosen.template.id, paper: chosen.paper.id };
  }

  /**
   * 12CB: the same document as print(), for checking the layout BEFORE printing. It writes nothing: no print-log row, and no
   * invoice is issued (an INVOICE preview only covers orders that already have one; the others are reported as skipped).
   * At most PREVIEW_MAX_ORDERS orders are rendered.
   */
  async preview(documentType: unknown, orderIds: unknown, opts: PrintOptions = {}) {
    const { type, ids } = this.validate(documentType, orderIds);
    const chosen = this.resolve(type, opts.template);
    const entries = await this.loadOrders(ids);
    const rows = this.classify(type, entries, new Map(), opts.canIssueInvoices ?? true);
    const okIds = new Set(rows.filter((r) => r.printable).map((r) => r.id));
    const skipped = rows.filter((r) => !r.printable).map((r) => ({ id: r.id, orderNumber: r.orderNumber, reason: r.reason }));
    let printable = entries.filter((e) => okIds.has(e.id)).map((e) => e.order as any);
    if (type === 'INVOICE') {
      for (const o of printable.filter((x: any) => !x.invoice)) skipped.push({ id: o.id, orderNumber: o.orderNumber, reason: 'No invoice has been issued yet, so there is nothing to preview. Printing will issue it.' });
      printable = printable.filter((o: any) => !!o.invoice);
    }
    if (printable.length === 0) {
      throw new BadRequestException({ message: 'None of the selected orders can be previewed with this template', skipped });
    }
    const shown = printable.slice(0, PREVIEW_MAX_ORDERS);
    const now = new Date();
    const buffer = await this.renderDocument(type, chosen, shown, now, null, false);
    return { buffer, filename: this.filename(type, shown, now, chosen), previewedCount: shown.length, selectedCount: ids.length, skipped, templateId: chosen.template.id, paper: chosen.paper.id };
  }

  /** The templates (and papers) a client may offer, grouped by document type. */
  templates() {
    return PRINT_TEMPLATES.map((t) => ({ id: t.id, documentType: t.documentType, label: t.label, description: t.description, papers: t.papers, defaultPaper: t.defaultPaper }));
  }

  private resolve(type: PrintDocumentType, input: TemplateSelectionInput | undefined): ResolvedTemplate {
    try {
      return resolveTemplate(type, input ?? {});
    } catch (err) {
      if (err instanceof TemplateSelectionError) throw new BadRequestException(err.message);
      throw err;
    }
  }

  private async renderDocument(type: PrintDocumentType, chosen: ResolvedTemplate, orders: any[], now: Date, actorId: string | null, mayIssue: boolean): Promise<Buffer> {
    const id = chosen.template.id;
    // 12CC: invoice-type templates are drawn by the shared InvoiceDocumentService (same renderer as the invoice export).
    if (id === 'STANDARD_INVOICE' || id === 'MARKETPLACE_SUMMARY') {
      return this.documents.renderCombined(await this.invoiceRecords(orders, actorId, mayIssue), chosen);
    }
    if (id === 'PACKING_CHECKLIST') return this.renderChecklist(orders, now, chosen);
    return this.renderLabels(orders, chosen);
  }

  /** The most recent prints of one order (all document types), newest first, with who printed them. */
  async historyForOrder(orderId: string, limit = 20) {
    const rows = await this.prisma.orderPrintLog.findMany({
      where: { orderId },
      orderBy: { printedAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
    });
    const userIds = [...new Set(rows.map((r) => r.printedById).filter((x): x is string => !!x))];
    const users = userIds.length ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
    const names = new Map(users.map((u) => [u.id, u.name]));
    return rows.map((r) => ({
      id: r.id,
      documentType: r.documentType,
      batchId: r.batchId,
      printedAt: r.printedAt,
      printedBy: r.printedById ? { id: r.printedById, name: names.get(r.printedById) ?? null } : null,
    }));
  }

  // ------------------------------------------------------------------------------------------------ renderers
  private async invoiceRecords(orders: any[], actorId: string | null, mayIssue: boolean): Promise<any[]> {
    const records: any[] = [];
    for (const o of orders) {
      // an order in an issuable status with no invoice yet gets one exactly as opening its PDF does (idempotent).
      // A preview (mayIssue=false) never issues: it only receives orders that already have an invoice.
      if (!o.invoice && mayIssue) await this.invoices.issueForOrder(o.id, { actorId, via: 'PRINT' });
      records.push(await this.invoices.findOne(o.id));
    }
    return records;
  }

  private shopNameFor(orders: any[]): string {
    const names = [...new Set(orders.map((o) => o.store?.name).filter(Boolean))] as string[];
    return names.length === 1 ? names[0] : getSeller().name;
  }

  /** 12CB: the consolidated packing checklist (identical products grouped, every order number kept) with product images. */
  private async renderChecklist(orders: any[], now: Date, chosen: ResolvedTemplate): Promise<Buffer> {
    const list = buildPickingList(orders.map((o) => ({ orderNumber: o.orderNumber, items: o.items })));
    // images are best effort and time-boxed: any that cannot be fetched print as "No image"
    const images = await loadProductImages(list.rows.map((r) => r.imageUrl));
    return renderPackingChecklistPdf(list, { paper: chosen.paper, printedAt: now, storeName: this.shopNameFor(orders), images });
  }

  private renderLabels(orders: any[], chosen: ResolvedTemplate): Promise<Buffer> {
    const seller = getSeller();
    const labels = orders.map((o) => {
      const payment = computeInvoicePaymentSummary({ paymentStatus: o.paymentStatus, total: o.total, payments: o.payments ?? [] });
      return buildLabelData({
        order: o,
        sender: {
          name: o.store?.name || seller.name,
          phone: o.store?.phone || seller.phone || null,
          addressLines: o.store?.address ? [o.store.address] : seller.addressLines,
        },
        payment,
        paymentMethod: paymentMethodLabel(o.payments),
        qrFits,
        barcodeFits: isCode128Encodable,
      });
    });
    return renderCourierLabelsPdf(labels, { paper: chosen.paper });
  }

  private filename(type: PrintDocumentType, orders: any[], now: Date, chosen?: ResolvedTemplate): string {
    const stamp = now.toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const byTemplate = { STANDARD_INVOICE: 'invoice', MARKETPLACE_SUMMARY: 'purchase-summary', PACKING_CHECKLIST: 'packing-checklist', COURIER_LABEL: 'shipping-label' } as const;
    const base = chosen ? byTemplate[chosen.template.id] : { INVOICE: 'invoice', PICKING_LIST: 'packing-checklist', SHIPPING_LABEL: 'shipping-label' }[type];
    if (orders.length === 1 && type !== 'PICKING_LIST') return `${base}-${String(orders[0].orderNumber).replace(/[^A-Za-z0-9._-]/g, '_')}.pdf`;
    const plural = { invoice: 'invoices', 'purchase-summary': 'purchase-summaries', 'packing-checklist': 'packing-checklist', 'shipping-label': 'shipping-labels' } as Record<string, string>;
    return `${plural[base] ?? base}-${stamp}.pdf`;
  }
}
