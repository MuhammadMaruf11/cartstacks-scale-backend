import { getSeller } from '../../config/seller.config';
import { useFont } from '../print/print-pdf.helpers';
import { formatCents } from './invoice-view.util';
import type { InvoiceView } from './invoice-view.util';

// PHASE 12C-A-F1 - draws ONE invoice from an InvoiceView (see invoice-view.util.ts). Kept free of the `pdfkit` import (the
// document is passed in) so the layout can be exercised with a recording stand-in under plain Node.
// PHASE 12C-A-F2 - professional A4 layout: business identity header (logo, name, address, contact, registration numbers),
// tables whose header row repeats on every page, rows that never split across pages, totals kept together, long addresses wrapped.
// The browser preview / print (frontend InvoiceTemplate + invoice-print.css) follows the same sections in the same order.
// Every figure printed here comes from the view: the totals block is view.summary, verbatim.
//
// Address: the schema has one address per order (the delivery address), so the invoice shows a "Customer" box and a
// "Delivery Address" box. There is no "Billing" box: a separate billing address does not exist and is never invented.

export const PAGE = { width: 595.28, height: 841.89, margin: 40 } as const;
/** Lowest y body content may reach; the strip below it holds "Invoice no - Page x of y" (drawInvoiceFooter). */
export const PAGE_BOTTOM = 790;
const CONTENT_W = PAGE.width - PAGE.margin * 2; // 515.28
const LEFT = PAGE.margin;
const RIGHT = PAGE.width - PAGE.margin;
const BLUE = '#1d4ed8';
const INK = '#111827';
const BODY = '#333333';
const MUTED = '#6b7280';
export const LOGO_BOX = { width: 150, height: 56 } as const;

export interface DrawOptions {
  /** The business logo (PNG / JPEG bytes + pixel size). Absent = no logo, never an error. */
  logo?: { buffer: Buffer; width: number; height: number } | null;
}

// column geometry of the items table (x, width)
const COL = { sl: [48, 30], desc: [85, 235], price: [330, 60], qty: [400, 60], total: [475, 70] } as const;

/** Scale to fit the box, never enlarging beyond the image's own size ratio; the aspect ratio is always kept. */
export function fitLogo(w: number, h: number, box: { width: number; height: number } = LOGO_BOX): { width: number; height: number } {
  if (!(w > 0) || !(h > 0)) return { width: 0, height: 0 };
  const k = Math.min(box.width / w, box.height / h);
  return { width: w * k, height: h * k };
}

type Doc = PDFKit.PDFDocument;

export function drawInvoice(doc: Doc, view: InvoiceView, opts: DrawOptions = {}): void {
  const seller = view.seller ?? getSeller();

  // helper: draw text with the right font (Bengali-aware) and return the height it took
  const put = (text: string, x: number, y: number, o: { w: number; size?: number; bold?: boolean; color?: string; align?: 'left' | 'right' | 'center' }): number => {
    useFont(doc, text, !!o.bold);
    doc.fontSize(o.size ?? 9).fillColor(o.color ?? BODY);
    const h = doc.heightOfString(text, { width: o.w });
    doc.text(text, x, y, { width: o.w, align: o.align ?? 'left' });
    return h;
  };

  // ------------------------------------------------------------------ header: business identity (left), INVOICE + meta (right)
  const top = PAGE.margin;
  let ly = top;
  const LEFT_W = 290;
  if (opts.logo) {
    const fit = fitLogo(opts.logo.width, opts.logo.height);
    try {
      doc.image(opts.logo.buffer, LEFT, ly, { width: fit.width, height: fit.height });
      ly += fit.height + 8;
    } catch {
      /* an undecodable logo must never fail the invoice */
    }
  }
  ly += put(seller.name, LEFT, ly, { w: LEFT_W, size: 14, bold: true, color: INK }) + 3;
  const legal = (seller as { legalName?: string | null }).legalName;
  if (legal && legal !== seller.name) ly += put(legal, LEFT, ly, { w: LEFT_W, size: 8.5 }) + 2;
  for (const line of seller.addressLines) ly += put(line, LEFT, ly, { w: LEFT_W, size: 8.5 }) + 1.5;
  const contact = [
    seller.phone ? `Mobile: ${seller.phone}` : '',
    seller.email ? `Email: ${seller.email}` : '',
    (seller as { website?: string | null }).website ? `Web: ${(seller as { website?: string | null }).website}` : '',
  ].filter(Boolean);
  for (const line of contact) ly += put(line, LEFT, ly, { w: LEFT_W, size: 8.5 }) + 1.5;
  const regs = (seller as { registrations?: Array<{ label: string; value: string }> }).registrations ?? [];
  for (const r of regs) ly += put(`${r.label}: ${r.value}`, LEFT, ly, { w: LEFT_W, size: 8.5, bold: true, color: INK }) + 1.5;
  ly += put(`Sold By: ${view.storeName?.trim() || seller.name}`, LEFT, ly, { w: LEFT_W, size: 8.5 }) + 1.5;

  const RX = 350;
  const RW = RIGHT - RX;
  doc.font('Helvetica-Bold').fontSize(22).fillColor(BLUE).text('INVOICE', RX, top, { align: 'right', width: RW });
  let ry = top + 30;
  const meta = (text: string) => {
    ry += put(text, RX, ry, { w: RW, size: 9, align: 'right' }) + 3;
  };
  meta(`Invoice No: ${view.invoiceNumber}`);
  if (view.orderNumber) meta(`Order No: ${view.orderNumber}`);
  // 12C-A-F1: the platform the order came from and that platform's own order reference
  meta(`Platform: ${view.platform.name}`);
  if (view.platform.orderId) meta(`Platform Order Ref: ${view.platform.orderId}`);
  if (view.externalOrderNumber) meta(`External Order No: ${view.externalOrderNumber}`);
  // Pinned to Asia/Dhaka: the server's own locale/timezone (UTC in most containers) must not shift the printed hour.
  const issued = new Date(view.issuedAt);
  const formattedDate =
    issued.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Dhaka' }) +
    ` (${issued.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Dhaka' })})`;
  meta(`Date: ${formattedDate}`);
  if (view.payment.method) meta(`Payment Method: ${view.payment.method}`);
  if (view.payment.status) meta(`Payment Status: ${view.payment.statusLabel}`);
  if (view.courier.name) meta(`Courier: ${view.courier.name}`);
  if (view.courier.trackingNumber) meta(`Tracking: ${view.courier.trackingNumber}`);

  const headEnd = Math.max(ly, ry) + 4;
  doc.moveTo(LEFT, headEnd).lineTo(RIGHT, headEnd).lineWidth(1).strokeColor(BLUE).stroke();
  doc.lineWidth(0.5);

  // ------------------------------------------------------------------ Customer / Delivery address (boxes grow with their text)
  const infoY = headEnd + 12;
  const BOX_W = 250;
  const addr = view.deliveryAddress;
  const zoneLine = view.deliveryZone ? `Zone: ${view.deliveryZone}` : null;
  const customerLines = [`Name: ${view.customer.name}`, `Mobile: ${view.customer.phone}`, ...(view.customer.email ? [`Email: ${view.customer.email}`] : [])];
  const measure = (t: string) => {
    useFont(doc, t);
    return doc.fontSize(8).heightOfString(t, { width: BOX_W - 16 });
  };
  const custH = customerLines.reduce((n, l) => n + measure(l) + 3, 0);
  const addrH = measure(addr) + (zoneLine ? measure(zoneLine) + 4 : 0);
  const boxHeight = Math.max(65, 24 + custH, 24 + addrH + 4);

  const drawBox = (title: string, x: number, body: () => void) => {
    doc.rect(x, infoY, BOX_W, boxHeight).lineWidth(0.5).strokeColor('#cccccc').stroke();
    put(title, x + 8, infoY + 7, { w: BOX_W - 16, size: 9, bold: true, color: BLUE });
    body();
  };
  drawBox('Customer', LEFT, () => {
    let cy = infoY + 22;
    for (const line of customerLines) cy += put(line, LEFT + 8, cy, { w: BOX_W - 16, size: 8 }) + 3;
  });
  drawBox('Delivery Address', RIGHT - BOX_W, () => {
    const h = put(addr, RIGHT - BOX_W + 8, infoY + 22, { w: BOX_W - 16, size: 8 });
    if (zoneLine) put(zoneLine, RIGHT - BOX_W + 8, infoY + 22 + h + 4, { w: BOX_W - 16, size: 8 });
  });

  // ------------------------------------------------------------------ items table (header repeats on every page)
  const drawTableHeader = (y: number): number => {
    doc.rect(LEFT, y, CONTENT_W, 20).lineWidth(0.5).fillAndStroke('#f3f4f6', '#e5e7eb');
    const th = (t: string, c: readonly [number, number], align: 'left' | 'right' | 'center' = 'left') => put(t, c[0], y + 6, { w: c[1], size: 9, bold: true, color: INK, align });
    th('SL.', COL.sl);
    th('Item Description', COL.desc);
    th('Price', COL.price, 'right');
    th('Quantity', COL.qty, 'center');
    th('Total', COL.total, 'right');
    return y + 25;
  };
  let y = drawTableHeader(infoY + boxHeight + 18);

  view.items.forEach((item) => {
    const sub = [item.sku ? `SKU: ${item.sku}` : '', item.variation ? `Variation: ${item.variation}` : ''].filter(Boolean).join('   ');
    useFont(doc, item.name);
    const nameH = doc.fontSize(8.5).heightOfString(item.name, { width: COL.desc[1] });
    let subH = 0;
    if (sub) {
      useFont(doc, sub);
      subH = doc.fontSize(7.5).heightOfString(sub, { width: COL.desc[1] }) + 1;
    }
    const rowHeight = Math.max(20, nameH + subH + 10);
    // a row is never split across pages; the next page starts with the table header again
    if (y + rowHeight > PAGE_BOTTOM) {
      doc.addPage();
      y = drawTableHeader(PAGE.margin);
    }
    put(item.name, COL.desc[0], y, { w: COL.desc[1], size: 8.5, color: INK });
    if (sub) put(sub, COL.desc[0], y + nameH + 1, { w: COL.desc[1], size: 7.5, color: MUTED });
    put(String(item.sl), COL.sl[0], y, { w: COL.sl[1], size: 8.5 });
    put(formatCents(item.unitPriceCents), COL.price[0], y, { w: COL.price[1], size: 8.5, align: 'right' });
    put(`${item.quantity} Pics`, COL.qty[0], y, { w: COL.qty[1], size: 8.5, align: 'center' });
    put(formatCents(item.lineTotalCents), COL.total[0], y, { w: COL.total[1], size: 8.5, align: 'right' });
    y += rowHeight;
    doc.moveTo(LEFT, y - 5).lineTo(RIGHT, y - 5).lineWidth(0.5).strokeColor('#e5e7eb').stroke();
  });

  // ------------------------------------------------------------------ totals (kept together on one page)
  useFont(doc, view.inWords, true);
  const wordsH = doc.fontSize(9).heightOfString(`In Words: ${view.inWords}`, { width: CONTENT_W });
  const footNote = (seller as { footerNote?: string | null }).footerNote ?? null;
  let noteH = 0;
  if (footNote) {
    useFont(doc, footNote);
    noteH = doc.fontSize(8).heightOfString(footNote, { width: CONTENT_W }) + 24;
  }
  const need = 40 + view.summary.length * 16 + 5 + 20 + wordsH + noteH;
  if (y + need > PAGE_BOTTOM) {
    doc.addPage();
    y = PAGE.margin;
  }

  y += 5;
  put('Total Qty:', 380, y, { w: 80, size: 8.5, bold: true, color: INK, align: 'right' });
  put(String(view.totalQty), COL.total[0], y, { w: COL.total[1], size: 8.5, bold: true, color: INK, align: 'right' });
  y += 15;
  doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(0.5).strokeColor('#cccccc').stroke();
  y += 10;

  // totals: view.summary, verbatim (the preview prints the same rows)
  for (const row of view.summary) {
    // a rule above Paid separates "what the invoice is" from "what has been settled"
    if (row.key === 'paid') {
      doc.moveTo(350, y).lineTo(RIGHT, y).lineWidth(0.5).strokeColor('#cccccc').stroke();
      y += 5;
    }
    put(`${row.label} :`, 330, y, { w: 140, size: 9, bold: row.emphasis, color: INK, align: 'right' });
    put(row.value, 475, y, { w: 80, size: 9, bold: row.emphasis, color: INK, align: 'right' });
    y += 16;
  }

  // in words, then the optional footer note
  y += 20;
  put(`In Words: ${view.inWords}`, LEFT, y, { w: CONTENT_W, size: 9, bold: true, color: INK });
  y += wordsH;
  if (footNote) {
    y += 24;
    put(footNote, LEFT, y, { w: CONTENT_W, size: 8, color: MUTED, align: 'center' });
  }
}

/**
 * Strip at the bottom of an already drawn page: "<invoice no>    Page x of y" (x / y count the pages of THIS invoice).
 * The bottom margin is zeroed while drawing so PDFKit does not open a new page for text below the margin.
 */
export function drawInvoiceFooter(doc: Doc, invoiceNumber: string, page: number, pages: number): void {
  const m = (doc as unknown as { page: { margins: { bottom: number } } }).page.margins;
  const keep = m.bottom;
  m.bottom = 0;
  const y = PAGE.height - 30;
  doc.moveTo(LEFT, y - 6).lineTo(RIGHT, y - 6).lineWidth(0.5).strokeColor('#e5e7eb').stroke();
  doc.font('Helvetica').fontSize(8).fillColor(MUTED);
  doc.text(invoiceNumber, LEFT, y, { width: CONTENT_W / 2, align: 'left', lineBreak: false });
  doc.text(`Page ${page} of ${pages}`, LEFT + CONTENT_W / 2, y, { width: CONTENT_W / 2, align: 'right', lineBreak: false });
  m.bottom = keep;
}
