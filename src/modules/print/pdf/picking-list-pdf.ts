import PDFDocument from 'pdfkit';
import { collectPdf, registerPrintFonts, useFont } from '../print-pdf.helpers';
import { PickingList, formatDhakaDateTime, formatPickingOrders } from '../print-data.util';

// PHASE 12C-A - the picking checklist: one A4 document for a whole selection of orders, grouped by SKU so the picker walks
// the shelves once and ticks each line. Only real order lines are listed; no images are fetched (printing never depends on
// a remote image host being reachable).

const LEFT = 40;
const RIGHT = 555;
const COL = { box: 40, sku: 70, name: 176, qty: 332, orders: 374 };
const W = { sku: 98, name: 150, qty: 36, orders: 181 };
const PAGE_BOTTOM = 770;

export function renderPickingListPdf(args: {
  list: PickingList;
  printedAt: Date;
  /** shop / seller name shown under the title */
  shopName: string;
  generatedBy?: string | null;
}): Promise<Buffer> {
  const { list, printedAt, shopName } = args;
  const doc = new PDFDocument({
    size: 'A4',
    margin: 40,
    bufferPages: true,
    info: { Title: 'Picking checklist', Creator: 'CartStacks Scale', Producer: 'CartStacks Scale', CreationDate: printedAt, ModDate: printedAt },
  });
  const done = collectPdf(doc);
  registerPrintFonts(doc);

  const header = (first: boolean): number => {
    let y = 40;
    if (first) {
      doc.font('Helvetica-Bold').fontSize(18).fillColor('#111827').text('Picking checklist', LEFT, y, { width: 300 });
      doc.font('Helvetica').fontSize(9).fillColor('#374151');
      doc.text(`Printed on: ${formatDhakaDateTime(printedAt)}`, 340, y + 2, { width: RIGHT - 340, align: 'right' });
      useFont(doc, shopName);
      doc.fontSize(9).text(shopName, 340, y + 14, { width: RIGHT - 340, align: 'right' });
      y += 30;
      doc.font('Helvetica').fontSize(10).fillColor('#374151');
      doc.text(`${list.orderCount} order${list.orderCount === 1 ? '' : 's'}  |  ${list.skuCount} product line${list.skuCount === 1 ? '' : 's'}  |  ${list.unitCount} unit${list.unitCount === 1 ? '' : 's'} to pick`, LEFT, y);
      y += 22;
    }
    doc.rect(LEFT, y, RIGHT - LEFT, 20).fillAndStroke('#f3f4f6', '#d1d5db');
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#111827');
    doc.text('Done', COL.box + 3, y + 6, { width: 26, lineBreak: false });
    doc.text('SKU', COL.sku, y + 6, { width: W.sku });
    doc.text('Product', COL.name, y + 6, { width: W.name });
    doc.text('Qty', COL.qty, y + 6, { width: W.qty, align: 'center' });
    doc.text('Order numbers', COL.orders, y + 6, { width: W.orders });
    return y + 26;
  };

  let y = header(true);

  if (list.rows.length === 0) {
    doc.font('Helvetica').fontSize(10).fillColor('#6b7280').text('No items to pick in the selected orders.', LEFT, y + 6);
  }

  for (const row of list.rows) {
    const sku = row.sku ?? '-';
    const name = row.variation ? `${row.name}\n${row.variation}` : row.name;
    const orders = formatPickingOrders(row.orders);
    useFont(doc, sku);
    const hSku = doc.fontSize(9).heightOfString(sku, { width: W.sku });
    useFont(doc, name);
    const hName = doc.fontSize(9).heightOfString(name, { width: W.name });
    useFont(doc, orders);
    const hOrders = doc.fontSize(8.5).heightOfString(orders, { width: W.orders });
    const rowH = Math.max(22, hSku, hName, hOrders) + 10;
    if (y + rowH > PAGE_BOTTOM) {
      doc.addPage();
      y = header(false);
    }
    // tick box
    doc.rect(COL.box + 4, y + 1, 11, 11).lineWidth(0.8).strokeColor('#111827').stroke();
    useFont(doc, sku);
    doc.fontSize(9).fillColor('#111827').text(sku, COL.sku, y + 2, { width: W.sku });
    if (row.variation) {
      useFont(doc, row.name);
      doc.fontSize(9).fillColor('#111827').text(row.name, COL.name, y + 2, { width: W.name });
      useFont(doc, row.variation);
      doc.fontSize(8.5).fillColor('#374151').text(row.variation, COL.name, doc.y, { width: W.name });
    } else {
      useFont(doc, row.name);
      doc.fontSize(9).fillColor('#111827').text(row.name, COL.name, y + 2, { width: W.name });
    }
    doc.font('Helvetica-Bold').fontSize(12).fillColor('#111827').text(String(row.totalQty), COL.qty, y, { width: W.qty, align: 'center' });
    useFont(doc, orders);
    doc.fontSize(8.5).fillColor('#374151').text(orders, COL.orders, y + 2, { width: W.orders });
    y += rowH;
    doc.moveTo(LEFT, y - 4).lineTo(RIGHT, y - 4).lineWidth(0.5).strokeColor('#e5e7eb').stroke();
  }

  // total
  if (list.rows.length) {
    if (y + 30 > PAGE_BOTTOM) {
      doc.addPage();
      y = header(false);
    }
    y += 6;
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#111827');
    doc.text('Total units to pick:', COL.sku, y, { width: COL.qty - COL.sku - 6, align: 'right' });
    doc.text(String(list.unitCount), COL.qty, y, { width: W.qty, align: 'center' });
  }

  // page numbers (the bottom margin is lifted for the footer only; otherwise PDFKit would add a blank page)
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(8).fillColor('#6b7280');
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, LEFT, 812, { width: RIGHT - LEFT, align: 'center', lineBreak: false });
  }
  doc.end();
  return done;
}
