import PDFDocument from 'pdfkit';
import { PdfKitCanvas } from '../../print/pdf/canvas.pdfkit';
import { collectPdf, registerPrintFonts } from '../../print/print-pdf.helpers';
import { pageSize } from './order-pdf-export.columns';
import type { PdfReportModel } from './order-pdf-export.core';
import { renderReport } from './order-pdf-export.layout';

/**
 * 12CD - the production renderer: a PDFKit document (buffered, so "Page i of N" can be added at the end) wrapped in the shared
 * PdfKitCanvas. Fonts: Helvetica, or the bundled Bengali-capable font for any text that needs it (same helper as the invoices).
 * Margins are 0 on purpose: the layout positions everything itself and the canvas draws single, pre-wrapped lines.
 */
export async function renderOrdersPdf(model: PdfReportModel): Promise<Buffer> {
  const { width, height } = pageSize(model.paper, model.orientation);
  const doc = new PDFDocument({
    size: [width, height],
    margin: 0,
    bufferPages: true,
    info: { Title: model.title, Creator: 'CartStacks Scale', Producer: 'CartStacks Scale', CreationDate: model.generatedAt, ModDate: model.generatedAt },
  });
  const done = collectPdf(doc);
  registerPrintFonts(doc);
  try {
    await renderReport(new PdfKitCanvas(doc), model);
  } finally {
    doc.end();
  }
  return done;
}
