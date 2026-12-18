import PDFDocument from 'pdfkit';
import { collectPdf, drawCode128, drawQr, registerPrintFonts, useFont } from '../print-pdf.helpers';
import { LabelData, formatDhakaDate, formatTk } from '../print-data.util';

// PHASE 12C-A - shipping labels, one 4 x 6 inch page per order (the standard thermal-label size). Everything printed comes
// from the order row: the barcode / QR encode the stored courier tracking number or the real order number, the COD box is
// the amount still due according to the payment ledger. Nothing is generated or guessed; an area with no data is simply
// left out (e.g. no tracking line is invented for an order that has no tracking number).

const W = 288;
const H = 432;
const PAD = 14;
const INNER = W - PAD * 2;

export function renderShippingLabelsPdf(labels: LabelData[], generatedAt: Date): Promise<Buffer> {
  if (!labels.length) return Promise.reject(new Error('No labels to render'));
  const doc = new PDFDocument({
    autoFirstPage: false,
    margin: 0,
    info: {
      Title: labels.length === 1 ? `Shipping label ${labels[0].orderNumber}` : `Shipping labels (${labels.length})`,
      Creator: 'CartStacks Scale',
      Producer: 'CartStacks Scale',
      CreationDate: generatedAt,
      ModDate: generatedAt,
    },
  });
  const done = collectPdf(doc);
  registerPrintFonts(doc);
  for (const label of labels) {
    doc.addPage({ size: [W, H], margin: 0 });
    drawLabel(doc, label);
  }
  doc.end();
  return done;
}

// Draws `text` in one line, shrinking the font (down to minSize) until it fits `width`.
function fitText(doc: PDFKit.PDFDocument, text: string, x: number, y: number, width: number, size: number, minSize: number, opts: { bold?: boolean; align?: 'left' | 'center' | 'right' } = {}) {
  let s = size;
  useFont(doc, text, opts.bold);
  while (s > minSize && doc.fontSize(s).widthOfString(text) > width) s -= 0.5;
  doc.fontSize(s).text(text, x, y, { width, align: opts.align ?? 'left', lineBreak: false, ellipsis: true });
}

export function drawLabel(doc: PDFKit.PDFDocument, l: LabelData): void {
  // outer frame
  doc.rect(6, 6, W - 12, H - 12).lineWidth(0.8).strokeColor('#000000').stroke();

  // header: shop + order date
  doc.fillColor('#000000');
  fitText(doc, l.sender.name, PAD, 16, 175, 12, 8, { bold: true });
  doc.font('Helvetica').fontSize(8).fillColor('#374151').text(formatDhakaDate(l.orderDate), PAD + 180, 18, { width: INNER - 180, align: 'right', lineBreak: false });
  doc.moveTo(PAD, 34).lineTo(W - PAD, 34).lineWidth(0.6).strokeColor('#000000').stroke();

  // barcode (the stored tracking number, otherwise the order number)
  const drawn = drawCode128(doc, l.barcodeValue, PAD, 42, INNER, 52);
  doc.fillColor('#000000');
  const caption = `${l.barcodeKind === 'TRACKING' ? 'Tracking No' : 'Order No'}: ${l.barcodeValue}`;
  fitText(doc, caption, PAD, drawn ? 98 : 44, INNER, 9, 6.5, { bold: true, align: 'center' });

  // courier + COD box
  let y = 118;
  doc.fillColor('#111827');
  if (l.courierName) {
    useFont(doc, l.courierName);
    doc.fontSize(9).text(`Courier: ${l.courierName}`, PAD, y, { width: 150, height: 11, ellipsis: true });
    y += 13;
  }
  if (l.trackingNumber) {
    useFont(doc, l.trackingNumber);
    doc.fontSize(8.5).text(`Tracking: ${l.trackingNumber}`, PAD, y, { width: 150, height: 11, ellipsis: true });
    y += 13;
  } else {
    doc.font('Helvetica-Oblique').fontSize(8).fillColor('#6b7280').text('No courier tracking assigned yet', PAD, y, { width: 150 });
  }
  const bx = 172;
  const bw = W - PAD - bx;
  doc.rect(bx, 112, bw, 42).lineWidth(1.4).strokeColor('#000000').stroke();
  doc.fillColor('#000000');
  if (l.collectAmount === null) {
    doc.font('Helvetica-Bold').fontSize(7).text('PAYMENT', bx + 4, 117, { width: bw - 8, align: 'center', lineBreak: false });
    fitText(doc, 'Amount not recorded', bx + 4, 133, bw - 8, 10, 6, { bold: true, align: 'center' });
  } else if (l.collectAmount <= 0) {
    doc.font('Helvetica-Bold').fontSize(7).text('DO NOT COLLECT', bx + 4, 117, { width: bw - 8, align: 'center', lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(18).text('PAID', bx + 4, 130, { width: bw - 8, align: 'center', lineBreak: false });
  } else {
    doc.font('Helvetica-Bold').fontSize(7).text('COLLECT', bx + 4, 117, { width: bw - 8, align: 'center', lineBreak: false });
    fitText(doc, `TK ${formatTk(l.collectAmount)}`, bx + 4, 130, bw - 8, 16, 8, { bold: true, align: 'center' });
  }
  if (l.paymentMethod) {
    useFont(doc, l.paymentMethod);
    doc.fillColor('#374151').fontSize(7).text(l.paymentMethod, bx, 157, { width: bw, align: 'center', height: 9, ellipsis: true });
  }
  doc.moveTo(PAD, 172).lineTo(W - PAD, 172).lineWidth(0.6).strokeColor('#000000').stroke();

  // recipient (left) + QR (right)
  const qrSize = 80;
  doc.font('Helvetica').fontSize(7).fillColor('#6b7280').text('DELIVER TO', PAD, 178, { lineBreak: false });
  const leftW = INNER - qrSize - 6;
  doc.fillColor('#000000');
  fitText(doc, l.recipient.name, PAD, 189, leftW, 14, 10, { bold: true });
  doc.font('Helvetica-Bold').fontSize(12).text(l.recipient.phone, PAD, 208, { width: leftW, lineBreak: false });
  useFont(doc, l.recipient.address);
  doc.fontSize(9.5).fillColor('#111827').text(l.recipient.address, PAD, 226, { width: leftW, height: 78, ellipsis: true });
  if (l.recipient.zone) {
    useFont(doc, l.recipient.zone, true);
    doc.fontSize(9).fillColor('#000000').text(`Zone: ${l.recipient.zone}`, PAD, 308, { width: leftW, height: 11, ellipsis: true, lineBreak: false });
  }
  drawQr(doc, l.qrValue, W - PAD - qrSize, 180, qrSize);
  doc.moveTo(PAD, 326).lineTo(W - PAD, 326).lineWidth(0.6).strokeColor('#000000').stroke();

  // sender
  doc.font('Helvetica').fontSize(7).fillColor('#6b7280').text('FROM', PAD, 331, { lineBreak: false });
  doc.fillColor('#111827');
  useFont(doc, l.sender.name, true);
  doc.fontSize(9.5).text(l.sender.name, PAD, 341, { width: INNER, height: 12, ellipsis: true, lineBreak: false });
  let sy = 354;
  if (l.sender.phone) {
    doc.font('Helvetica').fontSize(8.5).text(`Phone: ${l.sender.phone}`, PAD, sy, { width: INNER, lineBreak: false });
    sy += 11;
  }
  if (l.sender.addressLines.length) {
    const addr = l.sender.addressLines.join(', ');
    useFont(doc, addr);
    doc.fontSize(8).text(addr, PAD, sy, { width: INNER, height: 22, ellipsis: true });
  }

  // footer
  doc.moveTo(PAD, 396).lineTo(W - PAD, 396).lineWidth(0.6).strokeColor('#000000').stroke();
  useFont(doc, l.orderNumber, true);
  doc.fillColor('#000000').fontSize(9).text(`Order ${l.orderNumber}`, PAD, 404, { width: 150, height: 11, ellipsis: true, lineBreak: false });
  doc.font('Helvetica-Bold').fontSize(9).text(`Qty: ${l.totalQty}${l.itemLines > 1 ? ` (${l.itemLines} items)` : ''}`, PAD + 150, 404, { width: INNER - 150, align: 'right', lineBreak: false });
}
