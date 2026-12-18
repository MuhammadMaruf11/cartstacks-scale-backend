import { drawLines, fitImage, fitLine, forEachPage, lineHeight, wrapText } from './canvas';
import type { Canvas, CanvasImage } from './canvas';
import { formatDhakaDate } from '../print-data.util';
import { formatCents } from '../../invoices/invoice-view.util';
import type { InvoiceView } from '../../invoices/invoice-view.util';

// PHASE 12CB - template MARKETPLACE_SUMMARY: a seller-centre style "Purchase Summary" for ONE order per page-set (a batch starts
// each order on a fresh page). Structure follows the reference summary:
//   header (logo + store / "Purchase Summary") -> Order Details (Order ID, Order Date, Invoice ID, Paid by, Deliver To, Phone,
//   Delivery Address, Bill To, Phone, Billing Address) -> Ordered Items (# Product Name, Shop SKU, Seller SKU, Size/Variation,
//   Paid price, Price, Item Total; header row repeats on every page; rows never split) -> Subtotal, Shipping Cost, Voucher, Total.
//
// Data honesty (the schema has no billing address, one SKU per line, no marketplace SKU):
//  - Bill To is the customer; the billing address is printed as "Same as delivery address" (never a made-up address).
//  - Seller SKU / Shop SKU both show the line's stored SKU.
//  - Price = unit price; Item Total = the line total; Paid price = unit price AFTER this line's share of the order voucher
//    (the voucher is spread proportionally to line totals with a largest-remainder split, so the shares add up exactly).
//  - The totals block is the invoice's own figures: Subtotal - Voucher + Shipping (+ platform fee, + adjustment) = Total.

const INK = '#111827';
const MUTED = '#4b5563';
const GRID = '#111827';
const SOFT = '#f3f4f6';
const ACCENT = '#ea580c';

export interface MarketplaceOptions {
  logo?: CanvasImage | null;
  /** shown under "Purchase Summary" (store / business name). Defaults to the invoice's store or seller name. */
  storeName?: string | null;
}

/** Spreads `discountCents` over lines in proportion to their totals; the shares sum to exactly the discount. */
export function allocateDiscount(lineTotals: number[], discountCents: number): number[] {
  const total = lineTotals.reduce((a, b) => a + Math.max(0, b), 0);
  const d = Math.max(0, Math.round(discountCents));
  if (!d || !total) return lineTotals.map(() => 0);
  const raw = lineTotals.map((t) => (Math.max(0, t) * d) / total);
  const base = raw.map(Math.floor);
  let left = d - base.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; left > 0 && k < order.length; k++, left--) base[order[k].i] += 1;
  return base;
}

export interface SummaryLine {
  sl: number;
  name: string;
  shopSku: string;
  sellerSku: string;
  variation: string;
  paidPrice: string;
  price: string;
  itemTotal: string;
}

export function buildSummaryLines(view: InvoiceView): SummaryLine[] {
  const shares = allocateDiscount(view.items.map((i) => i.lineTotalCents), view.totals.discountCents);
  return view.items.map((i, idx) => {
    const qty = i.quantity > 0 ? i.quantity : 1;
    const paidUnit = Math.round((i.lineTotalCents - shares[idx]) / qty);
    return {
      sl: i.sl,
      name: i.name,
      shopSku: i.sku ?? '-',
      sellerSku: i.sku ?? '-',
      variation: i.quantity > 1 ? [i.variation, `Qty: ${i.quantity}`].filter(Boolean).join(' | ') : (i.variation ?? ''),
      paidPrice: formatCents(paidUnit),
      price: formatCents(i.unitPriceCents),
      itemTotal: formatCents(i.lineTotalCents),
    };
  });
}

/** The totals block: only the rows that carry information, always ending in Total. Shown values are the invoice's own cents. */
export function buildSummaryTotals(view: InvoiceView): Array<{ label: string; value: string; strong?: boolean }> {
  const t = view.totals;
  const rows: Array<{ label: string; value: string; strong?: boolean }> = [
    { label: 'Subtotal:', value: formatCents(t.subtotalCents) },
    { label: 'Shipping Cost:', value: formatCents(t.deliveryCents) },
    { label: 'Voucher / Discount:', value: t.discountCents ? `-${formatCents(t.discountCents)}` : formatCents(0) },
  ];
  if (t.platformFeeCents) rows.push({ label: 'Platform fee:', value: formatCents(t.platformFeeCents) });
  if (t.adjustmentCents) rows.push({ label: 'Adjustment:', value: formatCents(t.adjustmentCents) });
  rows.push({ label: 'Total:', value: formatCents(t.totalCents), strong: true });
  return rows;
}

const COLS = [
  { key: 'sl', title: '#', f: 0.04, align: 'center' },
  { key: 'name', title: 'Product Name', f: 0.24, align: 'left' },
  { key: 'shopSku', title: 'Shop SKU', f: 0.14, align: 'left' },
  { key: 'sellerSku', title: 'Seller SKU', f: 0.14, align: 'left' },
  { key: 'variation', title: 'Size / Variation', f: 0.14, align: 'left' },
  { key: 'paidPrice', title: 'Paid price', f: 0.1, align: 'right' },
  { key: 'price', title: 'Price', f: 0.1, align: 'right' },
  { key: 'itemTotal', title: 'Item Total', f: 0.1, align: 'right' },
] as const;

export function drawMarketplaceSummaries(c: Canvas, views: InvoiceView[], opts: MarketplaceOptions = {}): void {
  const ranges: Array<{ first: number; last: number; no: string }> = [];
  views.forEach((v, i) => {
    if (i > 0) c.addPage();
    const first = c.pageCount() - 1;
    drawOne(c, v, opts);
    ranges.push({ first, last: c.pageCount() - 1, no: v.invoiceNumber });
  });
  forEachPage(c, (idx, total) => {
    const r = ranges.find((x) => idx >= x.first && idx <= x.last)!;
    const W = c.pageWidth();
    const H = c.pageHeight();
    const size = 7;
    c.text(`${r.no}  |  Page ${idx - r.first + 1} of ${r.last - r.first + 1}`, W * 0.067, H - W * 0.067 * 0.62 - size * 1.25, { size, color: '#6b7280', align: 'center', width: W - 2 * W * 0.067 });
    void total;
  });
}

function drawOne(c: Canvas, v: InvoiceView, opts: MarketplaceOptions): void {
  const W = c.pageWidth();
  const H = c.pageHeight();
  const m = W * 0.067;
  const CW = W - 2 * m;
  const k = Math.max(W / 595.28, 0.82);
  const fs = 8.5 * k;
  const pad = 3.5 * k;
  const lh = lineHeight(fs);
  const bottom = H - m - 16;
  let y = m;

  // ---------------------------------------------------------------- header
  const store = (opts.storeName ?? v.storeName ?? v.seller?.name ?? 'Store').trim();
  const hasLogo = !!(opts.logo && opts.logo.width > 0 && opts.logo.height > 0);
  const logoCell = hasLogo ? 66 * k : 0; // no empty logo box when the business has no logo
  const headH = Math.max(66 * k, 54 * k);
  c.rect(m, y, CW, headH, { stroke: GRID, lineWidth: 0.8 });
  c.rect(m, y, CW, 2.5, { fill: ACCENT });
  if (hasLogo) c.line(m + logoCell, y, m + logoCell, y + headH, { stroke: GRID, lineWidth: 0.8 });
  if (hasLogo && opts.logo) {
    const f = fitImage(opts.logo.width, opts.logo.height, logoCell - 8, headH - 10);
    c.image(opts.logo, m + (logoCell - f.width) / 2, y + (headH - f.height) / 2 + 1, f.width, f.height);
  }
  const tx = m + logoCell + (hasLogo ? 8 : 10);
  const tw = CW - logoCell - (hasLogo ? 14 : 20);
  let ty = y + 9 * k;
  ty = fitLine(c, 'Purchase Summary', tx, ty, tw, 15 * k, 9, { bold: true, color: INK }) > 0 ? ty + lineHeight(15 * k) : ty;
  const sub = store;
  fitLine(c, sub, tx, ty, tw, 10 * k, 6.5, { color: MUTED });
  y += headH + 9 * k;

  // ---------------------------------------------------------------- order details
  c.text('Order Details:', m, y, { size: 10 * k, bold: true, color: INK, width: CW });
  y += lineHeight(10 * k) + 3;
  const lw1 = CW * 0.15, vw1 = CW * 0.37, lw2 = CW * 0.13, vw2 = CW - lw1 - vw1 - lw2;
  const xs = [m, m + lw1, m + lw1 + vw1, m + lw1 + vw1 + lw2];
  const wrapIn = (text: string, w: number, bold = false) => wrapText(c, text || '-', w - 2 * pad, fs, bold);
  const detailRow = (cells: Array<{ x: number; w: number; text: string; bold?: boolean }>, totalW?: number) => {
    const wrapped = cells.map((cell) => wrapIn(cell.text, cell.w, cell.bold));
    const h = Math.max(...wrapped.map((l) => l.length)) * lh + 2 * pad - 1;
    if (y + h > bottom) {
      c.addPage();
      y = m;
    }
    c.rect(m, y, totalW ?? CW, h, { stroke: GRID, lineWidth: 0.6 });
    cells.forEach((cell, i) => {
      if (i > 0) c.line(cell.x, y, cell.x, y + h, { stroke: GRID, lineWidth: 0.6 });
      drawLines(c, wrapped[i], cell.x + pad, y + pad - 0.5, { size: fs, bold: !!cell.bold, color: cell.bold ? INK : '#1f2937', width: cell.w - 2 * pad });
    });
    y += h;
  };
  const orderId = v.platform.orderId || v.orderNumber;
  const orderDate = v.orderDate ?? v.issuedAt;
  detailRow([{ x: xs[0], w: lw1, text: 'Order ID', bold: true }, { x: xs[1], w: vw1, text: orderId }, { x: xs[2], w: lw2, text: 'Order Date:', bold: true }, { x: xs[3], w: vw2, text: formatDhakaDate(orderDate) }]);
  detailRow([{ x: xs[0], w: lw1, text: 'Invoice ID:', bold: true }, { x: xs[1], w: vw1, text: v.invoiceNumber }, { x: xs[2], w: lw2, text: 'Paid by:', bold: true }, { x: xs[3], w: vw2, text: v.payment.method ?? '-' }]);
  detailRow([{ x: xs[0], w: lw1, text: 'Deliver To:', bold: true }, { x: xs[1], w: vw1, text: v.customer.name }, { x: xs[2], w: lw2, text: 'Phone:', bold: true }, { x: xs[3], w: vw2, text: v.customer.phone }]);
  const addr = [v.customer.name, v.deliveryAddress, v.deliveryZone].filter(Boolean).join(' ');
  detailRow([{ x: xs[0], w: lw1, text: 'Delivery Address:', bold: true }, { x: xs[1], w: CW - lw1, text: addr }]);
  detailRow([{ x: xs[0], w: lw1, text: 'Bill To:', bold: true }, { x: xs[1], w: vw1, text: v.customer.name }, { x: xs[2], w: lw2, text: 'Phone:', bold: true }, { x: xs[3], w: vw2, text: v.customer.phone }]);
  detailRow([{ x: xs[0], w: lw1, text: 'Billing Address:', bold: true }, { x: xs[1], w: CW - lw1, text: 'Same as delivery address' }]);
  y += 9 * k;

  // ---------------------------------------------------------------- items
  if (y + lineHeight(10 * k) + 3 + lh * 2 + 2 * pad > bottom) {
    c.addPage();
    y = m;
  }
  c.text('Ordered Items:', m, y, { size: 10 * k, bold: true, color: INK, width: CW });
  y += lineHeight(10 * k) + 3;

  const colX: number[] = [];
  const colW = COLS.map((col) => col.f * CW);
  colW.reduce((acc, w, i) => ((colX[i] = m + acc), acc + w), 0);
  const headerH = lh + 2 * pad + 2;
  const drawHeader = () => {
    c.rect(m, y, CW, headerH, { fill: SOFT, stroke: GRID, lineWidth: 0.6 });
    COLS.forEach((col, i) => {
      if (i > 0) c.line(colX[i], y, colX[i], y + headerH, { stroke: GRID, lineWidth: 0.6 });
      const lines = wrapText(c, col.title, colW[i] - 2 * pad, fs - 0.5, true);
      // a long title in a narrow column is shrunk to one line rather than clipped
      if (lines.length > 1) fitLine(c, col.title, colX[i] + pad, y + pad + 1, colW[i] - 2 * pad, fs - 0.5, 5.5, { bold: true, color: INK, align: 'center' });
      else c.text(col.title, colX[i] + pad, y + pad + 1, { size: fs - 0.5, bold: true, color: INK, align: 'center', width: colW[i] - 2 * pad });
    });
    y += headerH;
  };
  drawHeader();

  const lines = buildSummaryLines(v);
  const totals = buildSummaryTotals(v);
  const totRowH = lh + 2 * pad - 1;
  const totalsH = totals.length * totRowH + 2;
  const noItems = lines.length === 0;
  if (noItems) {
    c.rect(m, y, CW, lh + 2 * pad, { stroke: GRID });
    c.text('No items', m + pad, y + pad, { size: fs, color: MUTED, width: CW });
    y += lh + 2 * pad;
  }
  lines.forEach((ln, idx) => {
    const cellLines = COLS.map((col, i) => (col.key === 'sl' || col.align === 'right' ? [String((ln as any)[col.key])] : wrapText(c, (ln as any)[col.key] || '', colW[i] - 2 * pad, fs)));
    const rowH = Math.max(...cellLines.map((l) => l.length)) * lh + 2 * pad;
    const isLast = idx === lines.length - 1;
    // the last row travels with the totals block: totals are never orphaned on a page of their own
    const need = rowH + (isLast ? totalsH + 4 : 0);
    if (y + need > bottom) {
      c.addPage();
      y = m;
      drawHeader();
    }
    c.rect(m, y, CW, rowH, { stroke: GRID, lineWidth: 0.6 });
    COLS.forEach((col, i) => {
      if (i > 0) c.line(colX[i], y, colX[i], y + rowH, { stroke: GRID, lineWidth: 0.6 });
      const inner = colW[i] - 2 * pad;
      if (col.align === 'right' || col.key === 'sl') {
        const txt = cellLines[i][0];
        const ty2 = y + (rowH - lh) / 2 + 0.5;
        fitLine(c, txt, colX[i] + pad, ty2, inner, fs, 5.5, { color: '#1f2937', align: col.key === 'sl' ? 'center' : 'right' });
      } else {
        drawLines(c, cellLines[i], colX[i] + pad, y + pad, { size: fs, color: '#1f2937', width: inner });
      }
    });
    y += rowH;
  });

  // ---------------------------------------------------------------- totals (right aligned, kept together)
  if (noItems && y + totalsH > bottom) {
    c.addPage();
    y = m;
  }
  const tw2 = CW * 0.52;
  const tx2 = m + CW - tw2;
  const lblW = tw2 * 0.58;
  totals.forEach((r, i) => {
    const top = y + i * totRowH;
    c.rect(tx2, top, tw2, totRowH, { stroke: r.strong ? INK : GRID, lineWidth: r.strong ? 1 : 0.6, fill: r.strong ? SOFT : undefined });
    c.line(tx2 + lblW, top, tx2 + lblW, top + totRowH, { stroke: GRID, lineWidth: 0.6 });
    c.text(r.label, tx2 + pad, top + pad - 0.5, { size: fs, bold: !!r.strong, color: INK, align: 'right', width: lblW - 2 * pad });
    fitLine(c, r.value, tx2 + lblW + pad, top + pad - 0.5, tw2 - lblW - 2 * pad, fs, 5.5, { bold: !!r.strong, color: INK, align: 'right' });
  });
}
