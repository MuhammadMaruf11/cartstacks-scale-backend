import PDFDocument from 'pdfkit';

import { numberToWords } from './number-to-words.util';
import { collectPdf, registerPrintFonts } from '../print/print-pdf.helpers';
import { drawInvoice, drawInvoiceFooter } from './invoice-pdf.draw';
import type { DrawOptions } from './invoice-pdf.draw';
import type { InvoiceView } from './invoice-view.util';

export { numberToWords, drawInvoice };

// PHASE 12C-A: renderInvoicePdf() (single invoice) and renderInvoicesPdf() (a batch for bulk print, one invoice per page)
// both use drawInvoice(), so the single and the bulk invoice can never differ.
// PHASE 12C-A-F1: the input is an InvoiceView (invoice-view.util.ts) - the same object the admin preview reads.
// PHASE 12C-A-F2: `options.logo` carries the business logo bytes (loaded once by the service); every invoice of a batch gets a
// "Page x of y" strip counted per invoice (pages are buffered, then numbered).

/** One PDF holding every invoice, each starting on a fresh page. Throws if given none. */
/** 12CF-Final: `logoFor` picks each invoice's OWN logo (the one frozen in its snapshot); `logo` is the single fallback for every page. */
export type RenderOptions = DrawOptions & { logoFor?: (view: InvoiceView) => DrawOptions['logo'] };

export function renderInvoicesPdf(views: InvoiceView[], options: RenderOptions = {}): Promise<Buffer> {
  if (!views.length) return Promise.reject(new Error('No invoices to render'));
  // Fixed metadata (dates come from the invoice, not "now"): rendering the same invoice twice yields the same bytes,
  // which byte-range resume relies on. PDFKit derives the file ID from these fields.
  const issuedAt = new Date(views[0].issuedAt);
  const doc = new PDFDocument({
    size: 'A4',
    margin: 40,
    bufferPages: true,
    info: {
      Title: views.length === 1 ? views[0].invoiceNumber : `Invoices (${views.length})`,
      Creator: 'CartStacks Scale',
      Producer: 'CartStacks Scale',
      CreationDate: issuedAt,
      ModDate: issuedAt,
    },
  });
  const done = collectPdf(doc);
  registerPrintFonts(doc);
  const ranges: Array<{ first: number; last: number; no: string }> = [];
  views.forEach((v, i) => {
    if (i > 0) doc.addPage();
    const first = doc.bufferedPageRange().count - 1;
    drawInvoice(doc, v, { logo: options.logoFor ? options.logoFor(v) : options.logo });
    ranges.push({ first, last: doc.bufferedPageRange().count - 1, no: v.invoiceNumber });
  });
  for (const r of ranges) {
    for (let p = r.first; p <= r.last; p++) {
      doc.switchToPage(p);
      drawInvoiceFooter(doc, r.no, p - r.first + 1, r.last - r.first + 1);
    }
  }
  doc.flushPages();
  doc.end();
  return done;
}

export function renderInvoicePdf(view: InvoiceView, options: RenderOptions = {}): Promise<Buffer> {
  return renderInvoicesPdf([view], options);
}
