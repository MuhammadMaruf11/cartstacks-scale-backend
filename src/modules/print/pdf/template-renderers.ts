import PDFDocument from 'pdfkit';
import { collectPdf, registerPrintFonts } from '../print-pdf.helpers';
import { PdfKitCanvas } from './canvas.pdfkit';
import type { Canvas, CanvasImage } from './canvas';
import { drawMarketplaceSummaries } from './marketplace-summary.layout';
import { drawPackingChecklist } from './packing-checklist.layout';
import { drawCourierLabels } from './courier-label.layout';
import type { PaperSpec } from '../templates/print-templates.util';
import type { InvoiceView } from '../../invoices/invoice-view.util';
import type { PickingList, LabelData } from '../print-data.util';

// PHASE 12CB - PDFKit entry points of the canvas-based templates. Each one creates a document of the chosen paper size with NO
// automatic margins (the layouts own every coordinate and never let PDFKit paginate), draws through PdfKitCanvas, then
// numbers / closes it. The layouts themselves are covered by the plain-Node layout tests (print-12cb.test.mjs).

function render(paper: PaperSpec, title: string, draw: (c: Canvas) => void): Promise<Buffer> {
  const doc = new PDFDocument({
    size: [paper.width, paper.height],
    margin: 0,
    bufferPages: true,
    info: { Title: title, Creator: 'CartStacks Scale', Producer: 'CartStacks Scale' },
  });
  const done = collectPdf(doc);
  registerPrintFonts(doc);
  try {
    draw(new PdfKitCanvas(doc));
    doc.flushPages();
    doc.end();
  } catch (err) {
    doc.end();
    return done.then(() => Promise.reject(err), () => Promise.reject(err));
  }
  return done;
}

export function renderMarketplaceSummaryPdf(views: InvoiceView[], o: { paper: PaperSpec; logo?: CanvasImage | null; storeName?: string | null }): Promise<Buffer> {
  if (!views.length) return Promise.reject(new Error('No invoices to render'));
  return render(o.paper, views.length === 1 ? `Purchase Summary ${views[0].invoiceNumber}` : `Purchase Summaries (${views.length})`, (c) =>
    drawMarketplaceSummaries(c, views, { logo: o.logo ?? null, storeName: o.storeName ?? null }),
  );
}

export function renderPackingChecklistPdf(list: PickingList, o: { paper: PaperSpec; printedAt: Date; storeName?: string | null; images?: Map<string, CanvasImage | null> }): Promise<Buffer> {
  return render(o.paper, 'Packing Checklist', (c) => drawPackingChecklist(c, list, { printedAt: o.printedAt, storeName: o.storeName ?? null, images: o.images }));
}

export function renderCourierLabelsPdf(labels: LabelData[], o: { paper: PaperSpec }): Promise<Buffer> {
  if (!labels.length) return Promise.reject(new Error('No labels to render'));
  return render(o.paper, labels.length === 1 ? `Shipping label ${labels[0].orderNumber}` : `Shipping labels (${labels.length})`, (c) => drawCourierLabels(c, labels));
}
