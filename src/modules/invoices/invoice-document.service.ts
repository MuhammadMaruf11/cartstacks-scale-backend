import { Injectable } from '@nestjs/common';
import { InvoicesService } from './invoices.service';
import { renderMarketplaceSummaryPdf } from '../print/pdf/template-renderers';
import type { ResolvedTemplate } from '../print/templates/print-templates.util';

/**
 * 12CC - THE invoice document renderer. The All Orders print, the All Orders export, the Invoice Management export, preview and
 * print all draw their PDF here, from invoice records and the InvoiceView built by InvoicesService (frozen snapshot + payment
 * ledger), so the same invoice has the same figures and layout wherever it is opened. Nothing else may call the pdf renderers for
 * an invoice-type template.
 */
@Injectable()
export class InvoiceDocumentService {
  constructor(private readonly invoices: InvoicesService) {}

  /** One PDF for the given invoice records (as returned by InvoicesService.findOne / findRecordsByIds), in the order given. */
  async renderCombined(records: any[], chosen: Pick<ResolvedTemplate, 'template' | 'paper'>): Promise<Buffer> {
    if (chosen.template.id === 'MARKETPLACE_SUMMARY') {
      const { views, logo, storeName } = await this.invoices.prepareBatch(records);
      return renderMarketplaceSummaryPdf(views, { paper: chosen.paper as any, logo, storeName });
    }
    return this.invoices.renderBatch(records);
  }

  /** One invoice as its own PDF: exactly what a combined PDF would show for it. */
  renderOne(record: any, chosen: Pick<ResolvedTemplate, 'template' | 'paper'>): Promise<Buffer> {
    return this.renderCombined([record], chosen);
  }
}
