import { drawLines, fitBlock, fitImage, fitLine, forEachPage, lineHeight, wrapText } from './canvas';
import type { Canvas, CanvasImage } from './canvas';
import { formatDhakaDateTime } from '../print-data.util';
import type { PickingList, PickingRow } from '../print-data.util';

// PHASE 12CB - template PACKING_CHECKLIST. ONE consolidated checklist for every selected order, following the reference:
//   coloured bar, title, "Checklist printed on: ...", then a bordered table  SKU | Image | Product | Order Number | Quantity.
//
//  - Identical products / variations are ONE row (grouping is done by buildPickingList: SKU + variation, case / spacing
//    insensitive); Quantity is the total packing quantity for the whole selection.
//  - Every order number that needs the row is printed (an order that needs more than one unit shows "no x2"), so any order can
//    still be traced from the checklist. A row with more order numbers than fit on a page continues on the next page
//    ("(continued)") - order numbers are never cut off.
//  - Images keep their aspect ratio inside a square cell; a missing / unreadable image shows "No image" (the layout never
//    waits for or depends on a remote host).
//  - The table header repeats on every page, rows never split except the continuation case above, the totals strip is never
//    alone on a page, and there is never a trailing blank page.

const INK = '#111827';
const MUTED = '#6b7280';
const GRID = '#9ca3af';
const BAR = ['#86d19a', '#d8a4dc', '#9fb4dc', '#eba3a3'];
const BAR_FRAC = [0.3, 0.22, 0.3, 0.18];

export interface ChecklistOptions {
  storeName?: string | null;
  printedAt: Date | string | number;
  /** url -> decoded image (null = could not be loaded) */
  images?: Map<string, CanvasImage | null>;
}

const COLS = [
  { key: 'sku', title: 'SKU', f: 0.2 },
  { key: 'image', title: 'Image', f: 0.14 },
  { key: 'product', title: 'Product', f: 0.34 },
  { key: 'orders', title: 'Order Number', f: 0.22 },
  { key: 'qty', title: 'Quantity', f: 0.1 },
] as const;

export function orderLinesOf(row: PickingRow): string[] {
  return row.orders.map((o) => (o.qty > 1 ? `${o.orderNumber} x${o.qty}` : o.orderNumber));
}

export function drawPackingChecklist(c: Canvas, list: PickingList, opts: ChecklistOptions): void {
  const W = c.pageWidth();
  const H = c.pageHeight();
  const m = W * 0.05;
  const CW = W - 2 * m;
  const k = Math.max(W / 595.28, 0.82);
  const fs = 8.5 * k;
  const pad = 4 * k;
  const lh = lineHeight(fs);
  const bottom = H - m - 14;
  const colW = COLS.map((col) => col.f * CW);
  const colX: number[] = [];
  colW.reduce((acc, w, i) => ((colX[i] = m + acc), acc + w), 0);
  const imgSide = Math.min(colW[1] - 2 * pad, 52 * k);
  const minRowH = imgSide + 2 * pad;
  const headerH = lh + 2 * pad;
  let y = m;

  const drawTop = (first: boolean) => {
    if (first) {
      let bx = m;
      BAR_FRAC.forEach((f, i) => {
        c.rect(bx, y, f * CW, 5 * k, { fill: BAR[i] });
        bx += f * CW;
      });
      y += 5 * k + 10 * k;
      fitLine(c, 'Packing Checklist', m, y, CW, 22 * k, 12, { bold: true, color: INK });
      y += lineHeight(22 * k);
      const store = (opts.storeName ?? '').trim();
      if (store) {
        fitLine(c, store, m, y, CW, 10 * k, 6.5, { color: MUTED });
        y += lineHeight(10 * k);
      }
      c.text(`Checklist printed on: ${formatDhakaDateTime(opts.printedAt)}`, m, y + 2, { size: 9 * k, bold: true, color: INK, width: CW });
      y += lineHeight(9 * k) + 2;
      c.text(`${list.orderCount} order${list.orderCount === 1 ? '' : 's'}  |  ${list.skuCount} product${list.skuCount === 1 ? '' : 's'}  |  ${list.unitCount} unit${list.unitCount === 1 ? '' : 's'} to pack`, m, y + 1, { size: 8 * k, color: MUTED, width: CW });
      y += lineHeight(8 * k) + 8 * k;
    } else {
      c.text('Packing Checklist (continued)', m, y, { size: 9 * k, bold: true, color: INK, width: CW });
      y += lineHeight(9 * k) + 4 * k;
    }
  };
  const drawHeader = () => {
    c.rect(m, y, CW, headerH, { fill: '#f3f4f6', stroke: GRID, lineWidth: 0.7 });
    COLS.forEach((col, i) => {
      if (i > 0) c.line(colX[i], y, colX[i], y + headerH, { stroke: GRID, lineWidth: 0.7 });
      fitLine(c, col.title, colX[i] + pad, y + pad, colW[i] - 2 * pad, fs, 5.5, { bold: true, color: INK });
    });
    y += headerH;
  };
  const newPage = () => {
    c.addPage();
    y = m;
    drawTop(false);
    drawHeader();
  };

  drawTop(true);
  drawHeader();

  const totalsH = lh + 2 * pad + 2;
  if (list.rows.length === 0) {
    c.rect(m, y, CW, lh + 2 * pad, { stroke: GRID });
    c.text('No items to pack for the selected orders', m + pad, y + pad, { size: fs, color: MUTED, width: CW - 2 * pad });
    y += lh + 2 * pad;
  }

  const rowImage = (row: PickingRow): CanvasImage | null => (row.imageUrl ? (opts.images?.get(row.imageUrl) ?? null) : null);

  list.rows.forEach((row, rowIdx) => {
    const isLastRow = rowIdx === list.rows.length - 1;
    const skuLines = wrapText(c, row.sku ?? '-', colW[0] - 2 * pad, fs);
    const orderAll = orderLinesOf(row);
    const maxBody = bottom - (m + headerH + 40 * k); // the most a single row may use on a continuation page
    const prod = fitBlock(c, row.name, colW[2] - 2 * pad, Math.max(lh, maxBody - 2 * pad - (row.variation ? lh * 3 : 0)), fs, 5.5);
    const varLines = row.variation ? wrapText(c, row.variation, colW[2] - 2 * pad, prod.size) : [];
    const prodH = prod.lines.length * lineHeight(prod.size) + varLines.length * lineHeight(prod.size);

    // chunk the order numbers when they alone are taller than a page body (continuation rows)
    const maxLinesPerRow = Math.max(1, Math.floor((maxBody - 2 * pad) / lh));
    const chunks: string[][] = [];
    for (let i = 0; i < Math.max(1, orderAll.length); i += maxLinesPerRow) chunks.push(orderAll.slice(i, i + maxLinesPerRow));

    chunks.forEach((chunk, ci) => {
      const first = ci === 0;
      const isLastChunk = ci === chunks.length - 1;
      const leftH = first ? Math.max(prodH, skuLines.length * lh) : skuLines.length * lh + lh;
      const rowH = Math.max(first ? minRowH : lh + 2 * pad + lh, leftH + 2 * pad, chunk.length * lh + 2 * pad);
      const need = rowH + (isLastRow && isLastChunk ? totalsH + 3 : 0);
      if (y + need > bottom) newPage();
      c.rect(m, y, CW, rowH, { stroke: GRID, lineWidth: 0.7 });
      for (let i = 1; i < COLS.length; i++) c.line(colX[i], y, colX[i], y + rowH, { stroke: GRID, lineWidth: 0.7 });
      drawLines(c, skuLines, colX[0] + pad, y + pad, { size: fs, color: INK, width: colW[0] - 2 * pad });
      if (first) {
        const img = rowImage(row);
        const ix = colX[1] + (colW[1] - imgSide) / 2;
        const iy = y + (rowH - imgSide) / 2;
        if (img) {
          const f = fitImage(img.width, img.height, imgSide, imgSide);
          c.image(img, ix + (imgSide - f.width) / 2, iy + (imgSide - f.height) / 2, f.width, f.height);
        } else {
          c.rect(ix, iy, imgSide, imgSide, { fill: '#f9fafb', stroke: '#d1d5db', lineWidth: 0.5 });
          fitLine(c, 'No image', ix + 2, iy + (imgSide - lineHeight(6.5 * k)) / 2, imgSide - 4, 6.5 * k, 4.5, { color: MUTED, align: 'center' });
        }
        let ty = drawLines(c, prod.lines, colX[2] + pad, y + pad, { size: prod.size, color: INK, width: colW[2] - 2 * pad });
        if (varLines.length) drawLines(c, varLines, colX[2] + pad, ty, { size: prod.size, color: MUTED, width: colW[2] - 2 * pad });
        // the Quantity is the TOTAL packing quantity; continuation rows carry no quantity so it is never counted twice
        fitLine(c, String(row.totalQty), colX[4] + pad, y + (rowH - lineHeight(12 * k)) / 2, colW[4] - 2 * pad, 12 * k, 6, { bold: true, color: INK, align: 'center' });
      } else {
        c.text('(continued)', colX[0] + pad, y + pad + skuLines.length * lh, { size: fs, color: MUTED, width: colW[0] - 2 * pad });
      }
      drawLines(c, chunk, colX[3] + pad, y + pad, { size: fs, color: INK, width: colW[3] - 2 * pad });
      y += rowH;
    });
  });

  // totals strip: kept with the last row
  if (list.rows.length === 0 && y + totalsH > bottom) newPage();
  c.rect(m, y, CW, totalsH, { fill: '#f3f4f6', stroke: GRID, lineWidth: 0.7 });
  fitLine(
    c,
    `Total: ${list.orderCount} order${list.orderCount === 1 ? '' : 's'}  |  ${list.skuCount} product row${list.skuCount === 1 ? '' : 's'}  |  ${list.unitCount} unit${list.unitCount === 1 ? '' : 's'} to pack`,
    m + pad,
    y + pad + 1,
    CW - 2 * pad,
    fs,
    5.5,
    { bold: true, color: INK },
  );

  forEachPage(c, (idx, total) => {
    c.text(`Page ${idx + 1} of ${total}`, m, H - m * 0.7 - 8 * k * 1.25, { size: 7 * k, color: MUTED, align: 'center', width: CW });
  });
}
