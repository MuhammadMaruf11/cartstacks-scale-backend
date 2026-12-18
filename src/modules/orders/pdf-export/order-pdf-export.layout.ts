/**
 * 12CD - the four report layouts, drawn on the pdfkit-free `Canvas` of the print module (the same drawing surface the 12CB templates use).
 * Because layouts only talk to the Canvas, they run under plain `node --test` against the RecordingCanvas, which asserts that every line
 * fits its box and the page - that is how "no clipped column, no blank page, header repeated on every page" is tested here.
 *
 *  - Tables (compact list, customer / delivery sheet, item-wise): the header row repeats on every page; a row never starts so low that
 *    it is cut in half unless it is taller than a whole page, in which case it continues on the next page line by line; a group title
 *    is never left alone at the bottom of a page; the totals row is never alone on a page.
 *  - Long text (address, product list) is wrapped inside its column; a single unbreakable token (SKU, URL) is hard-split.
 *  - Page numbers ("Page i of N") and the generated date are added to every page at the end, when N is known.
 */
import { forEachPage, lineHeight, wrapText } from '../../print/pdf/canvas';
import type { Canvas } from '../../print/pdf/canvas';
import { PAGE_MARGIN } from './order-pdf-export.columns';
import type { ColumnDef } from './order-pdf-export.columns';
import {
  cellText, columnTotal, flattenItems, formatDate, formatMoney, groupItems, itemColumnTotal, itemCell, orderCell, statusLabel,
} from './order-pdf-export.core';
import type { ItemEntry, ItemGroup, PdfOrder, PdfReportModel } from './order-pdf-export.core';

const SIZE = 7.5;
const HEAD = 7.5;
const PAD_X = 3;
const PAD_Y = 2.6;
const COLOR = { text: '#111827', muted: '#6b7280', line: '#d1d5db', head: '#f3f4f6', zebra: '#fafafa', group: '#eef2ff', total: '#e5e7eb', warn: '#b91c1c' };
const MAX_CELL_LINES = 5000;
const YIELD_EVERY = 150;

const tick = () => new Promise<void>((r) => setImmediate(r));

interface Flow {
  c: Canvas;
  m: PdfReportModel;
  x0: number;
  x1: number;
  y: number;
  top: number;
  bottom: number;
  rows: number;
}

const width = (f: Flow) => f.x1 - f.x0;
const body = (f: Flow) => f.bottom - f.top;

function runningHeader(f: Flow): number {
  let y = f.top;
  f.c.text(f.m.title, f.x0, y, { size: 8, bold: true, color: COLOR.muted, width: width(f) * 0.7 });
  f.c.text('(continued)', f.x1 - 80, y, { size: 8, color: COLOR.muted, align: 'right', width: 80 });
  y += lineHeight(8) + 3;
  f.c.line(f.x0, y, f.x1, y, { stroke: COLOR.line, lineWidth: 0.5 });
  return y + 5;
}

function newPage(f: Flow) {
  f.c.addPage();
  f.y = runningHeader(f);
}

/** The title block of the first page: title, generated date / user, the filter summary, the size of the report. */
function titleBlock(f: Flow, ordersInReport: number) {
  const { c, m } = f;
  let y = f.top;
  const rightW = 190;
  const titleW = width(f) - rightW - 8;
  const titleLines = wrapText(c, m.title, titleW, 15, true).slice(0, 3);
  for (const l of titleLines) { c.text(l, f.x0, y, { size: 15, bold: true, color: COLOR.text, width: titleW }); y += lineHeight(15); }
  let ry = f.top + 1;
  c.text(`Generated: ${formatDate(m.generatedAt)}`, f.x1 - rightW, ry, { size: 8, color: COLOR.muted, align: 'right', width: rightW });
  ry += lineHeight(8);
  if (m.generatedBy) {
    for (const l of wrapText(c, `By: ${m.generatedBy}`, rightW, 8).slice(0, 2)) { c.text(l, f.x1 - rightW, ry, { size: 8, color: COLOR.muted, align: 'right', width: rightW }); ry += lineHeight(8); }
  }
  y = Math.max(y, ry) + 2;
  if (m.previewNote) {
    for (const l of wrapText(c, m.previewNote, width(f), 8, true)) { c.text(l, f.x0, y, { size: 8, bold: true, color: COLOR.warn, width: width(f) }); y += lineHeight(8); }
    y += 1;
  }
  for (const line of m.filterLines) {
    for (const l of wrapText(c, line, width(f), 8)) { c.text(l, f.x0, y, { size: 8, color: COLOR.text, width: width(f) }); y += lineHeight(8); }
  }
  const t = m.totals;
  const size = `${ordersInReport} order${ordersInReport === 1 ? '' : 's'} in this report${m.layout === 'COMPACT' || m.layout === 'CUSTOMER_DELIVERY' ? '' : ` · ${t.lineCount} item line${t.lineCount === 1 ? '' : 's'}`} · amounts in BDT`;
  c.text(size, f.x0, y, { size: 8, bold: true, color: COLOR.text, width: width(f) });
  y += lineHeight(8) + 3;
  c.line(f.x0, y, f.x1, y, { stroke: COLOR.line, lineWidth: 0.6 });
  f.y = y + 6;
}

// ------------------------------------------------------------------------------------------------ table engine
export interface RowSpec {
  kind: 'row' | 'group' | 'subtotal' | 'total';
  /** one text per column (kind row / subtotal / total) */
  cells?: string[];
  /** group title, or the label of a subtotal / total row */
  label?: string;
  /** the label of a subtotal / total row spans this many leading columns */
  labelSpan?: number;
}

interface TableSpec { cols: ColumnDef[]; widths: number[]; x: number }

const wrapCell = (c: Canvas, text: string, w: number, bold: boolean): string[] => {
  const lines = wrapText(c, text, Math.max(4, w - 2 * PAD_X), SIZE, bold);
  if (lines.length <= MAX_CELL_LINES) return lines.length ? lines : [''];
  const kept = lines.slice(0, MAX_CELL_LINES);
  kept[MAX_CELL_LINES - 1] = `${kept[MAX_CELL_LINES - 1].replace(/…$/, '')}…`;
  return kept;
};

function headerLines(f: Flow, t: TableSpec): string[][] {
  return t.cols.map((col, i) => wrapText(f.c, col.label, Math.max(4, t.widths[i] - 2 * PAD_X), HEAD, true));
}

function drawHeader(f: Flow, t: TableSpec, lines: string[][]) {
  const n = Math.max(1, ...lines.map((l) => l.length));
  const h = n * lineHeight(HEAD) + 2 * PAD_Y;
  f.c.rect(t.x, f.y, t.widths.reduce((a, b) => a + b, 0), h, { fill: COLOR.head, stroke: COLOR.line, lineWidth: 0.5 });
  let x = t.x;
  t.cols.forEach((col, i) => {
    lines[i].forEach((l, k) => f.c.text(l, x + PAD_X, f.y + PAD_Y + k * lineHeight(HEAD), { size: HEAD, bold: true, color: COLOR.text, align: col.align, width: t.widths[i] - 2 * PAD_X }));
    x += t.widths[i];
  });
  f.y += h;
}

/** A cell's lines plus the box each is aligned in, for one row spec. */
function layoutRow(f: Flow, t: TableSpec, r: RowSpec): Array<{ x: number; w: number; align: 'left' | 'right'; lines: string[]; bold: boolean }> {
  const totalW = t.widths.reduce((a, b) => a + b, 0);
  const bold = r.kind !== 'row';
  if (r.kind === 'group') return [{ x: t.x, w: totalW, align: 'left', lines: wrapCell(f.c, r.label ?? '', totalW, true), bold: true }];
  const span = r.kind === 'row' ? 0 : Math.min(r.labelSpan ?? 0, t.cols.length);
  const out: Array<{ x: number; w: number; align: 'left' | 'right'; lines: string[]; bold: boolean }> = [];
  let x = t.x;
  if (span > 0) {
    const w = t.widths.slice(0, span).reduce((a, b) => a + b, 0);
    out.push({ x, w, align: 'left', lines: wrapCell(f.c, r.label ?? '', w, true), bold: true });
    x += w;
  }
  for (let i = span; i < t.cols.length; i++) {
    out.push({ x, w: t.widths[i], align: t.cols[i].align, lines: wrapCell(f.c, r.cells?.[i] ?? '', t.widths[i], bold), bold });
    x += t.widths[i];
  }
  return out;
}

const rowFill = (k: RowSpec['kind'], zebra: boolean) => (k === 'group' ? COLOR.group : k === 'subtotal' ? COLOR.head : k === 'total' ? COLOR.total : zebra ? COLOR.zebra : undefined);

/**
 * Draws one row. Fits on the page -> drawn. Does not fit but fits an empty page -> page break first (header repeated). Taller than a
 * whole page -> continues line by line on the next pages (header repeated), so long text is never cut off.
 */
function drawRow(f: Flow, t: TableSpec, hdr: string[][], r: RowSpec, zebra: boolean, extraBelow = 0) {
  const cells = layoutRow(f, t, r);
  const nLines = Math.max(1, ...cells.map((x) => x.lines.length));
  const lh = lineHeight(SIZE);
  const totalW = t.widths.reduce((a, b) => a + b, 0);
  const brk = () => { newPage(f); drawHeader(f, t, hdr); };
  const headerH = Math.max(1, ...hdr.map((l) => l.length)) * lineHeight(HEAD) + 2 * PAD_Y;
  const fullH = body(f) - (runningHeaderHeight() + headerH);
  let start = 0;
  let first = true;
  for (let guard = 0; start < nLines && guard < nLines + 50; guard++) {
    const remaining = nLines - start;
    const avail = f.bottom - f.y;
    const fit = Math.floor((avail - 2 * PAD_Y) / lh);
    const fullRowH = remaining * lh + 2 * PAD_Y;
    if (fit >= remaining && avail >= fullRowH + extraBelow) { slice(start, remaining); start = nLines; break; }
    if (first && fullRowH + extraBelow <= fullH) { brk(); continue; }
    if (fit < 2 && remaining > fit) { brk(); continue; }
    const n = Math.min(fit, remaining);
    slice(start, n);
    start += n;
    first = false;
    if (start < nLines) brk();
  }
  f.rows += 1;

  function slice(from: number, count: number) {
    const h = count * lh + 2 * PAD_Y;
    const fill = rowFill(r.kind, zebra);
    if (fill) f.c.rect(t.x, f.y, totalW, h, { fill });
    for (const cell of cells) {
      cell.lines.slice(from, from + count).forEach((l, k) => { if (l) f.c.text(l, cell.x + PAD_X, f.y + PAD_Y + k * lh, { size: SIZE, bold: cell.bold, color: COLOR.text, align: cell.align, width: cell.w - 2 * PAD_X }); });
    }
    f.c.line(t.x, f.y + h, t.x + totalW, f.y + h, { stroke: COLOR.line, lineWidth: r.kind === 'total' ? 0.9 : 0.35 });
    f.y += h;
  }
}

// the running header is title line + rule + gap; the same numbers runningHeader() uses
const runningHeaderHeight = () => lineHeight(8) + 3 + 5;

async function drawTable(f: Flow, t: TableSpec, rows: Iterable<RowSpec>): Promise<void> {
  const hdr = headerLines(f, t);
  const headerH = Math.max(1, ...hdr.map((l) => l.length)) * lineHeight(HEAD) + 2 * PAD_Y;
  const firstRowH = lineHeight(SIZE) + 2 * PAD_Y;
  if (f.y + headerH + firstRowH > f.bottom) newPage(f);
  drawHeader(f, t, hdr);
  let zebra = false;
  let n = 0;
  for (const r of rows) {
    // a group title is never left alone at the bottom of a page: it needs room for itself and its first rows
    const keep = r.kind === 'group' ? firstRowH * 2 : 0;
    drawRow(f, t, hdr, r, r.kind === 'row' ? (zebra = !zebra) : false, keep);
    if (++n % YIELD_EVERY === 0) await tick();
  }
}

/** Label span for subtotal / total rows: the leading columns before the first summed one (at least one column must carry the label). */
function totalsRow(cols: ColumnDef[], label: string, value: (col: ColumnDef) => string | null, kind: 'subtotal' | 'total'): RowSpec[] {
  const firstSum = cols.findIndex((x) => x.sum && value(x) !== null);
  const cells = cols.map((col) => value(col) ?? '');
  if (firstSum === -1) return [];
  if (firstSum === 0) return [{ kind: 'group', label }, { kind, label: '', labelSpan: 0, cells }];
  return [{ kind, label, labelSpan: firstSum, cells }];
}

// ------------------------------------------------------------------------------------------------ summary block
async function drawSummary(f: Flow) {
  const { c, m } = f;
  if (!m.includeTotals) return;
  const t = m.totals;
  const hasMargin = m.columns.some((x) => x.key === 'itemMargin');
  const lines: Array<[string, string, boolean]> = [
    [`Orders in this report`, String(t.orderCount), true],
    [`Item lines / units`, `${t.lineCount} / ${t.unitCount}`, false],
    [`Subtotal`, formatMoney(t.subtotalMinor), false],
    [`Discount`, formatMoney(t.discountMinor), false],
    [`Delivery charge`, formatMoney(t.deliveryChargeMinor), false],
    [`Platform fee`, formatMoney(t.platformFeeMinor), false],
    [`Grand total (all ${t.orderCount} order${t.orderCount === 1 ? '' : 's'})`, formatMoney(t.totalMinor), true],
  ];
  if (t.activeCount !== t.orderCount) lines.push([`Excluding cancelled / returned / refunded / failed (${t.activeCount} order${t.activeCount === 1 ? '' : 's'})`, formatMoney(t.activeTotalMinor), true]);
  if (hasMargin) lines.push([`Margin (lines with a recorded cost${t.itemsWithoutCost ? `; ${t.itemsWithoutCost} line${t.itemsWithoutCost === 1 ? '' : 's'} without cost not counted` : ''})`, formatMoney(t.marginMinor), false]);
  const boxW = Math.min(width(f), 330);
  const labelW = boxW - 90;
  const lh = lineHeight(8);
  const wrapped = lines.map(([label, value, bold]) => ({ label: wrapText(c, label, labelW - 2 * PAD_X, 8, bold), value, bold }));
  const statusRows = t.byStatus;
  const h = lh + 6 + wrapped.reduce((s, w) => s + Math.max(1, w.label.length) * lh + 4, 0) + (statusRows.length ? lh + 6 + statusRows.length * (lh + 3) : 0);
  if (f.y + h + 8 > f.bottom) newPage(f);
  else f.y += 8;
  c.text('Report totals', f.x0, f.y, { size: 9, bold: true, color: COLOR.text, width: boxW });
  f.y += lh + 4;
  for (const w of wrapped) {
    const rowH = Math.max(1, w.label.length) * lh + 4;
    if (w.bold) c.rect(f.x0, f.y, boxW, rowH, { fill: COLOR.head });
    w.label.forEach((l, k) => c.text(l, f.x0 + PAD_X, f.y + 2 + k * lh, { size: 8, bold: w.bold, color: COLOR.text, width: labelW - 2 * PAD_X }));
    c.text(w.value, f.x0 + labelW, f.y + 2, { size: 8, bold: w.bold, color: COLOR.text, align: 'right', width: boxW - labelW - PAD_X });
    c.line(f.x0, f.y + rowH, f.x0 + boxW, f.y + rowH, { stroke: COLOR.line, lineWidth: 0.35 });
    f.y += rowH;
  }
  if (statusRows.length) {
    f.y += 6;
    c.text('By order status', f.x0, f.y, { size: 8, bold: true, color: COLOR.muted, width: boxW });
    f.y += lh;
    for (const s of statusRows) {
      c.text(statusLabel(s.status), f.x0 + PAD_X, f.y + 1.5, { size: 8, color: COLOR.text, width: labelW - 2 * PAD_X });
      c.text(`${s.count} · ${formatMoney(s.totalMinor)}`, f.x0 + labelW - 60, f.y + 1.5, { size: 8, color: COLOR.text, align: 'right', width: boxW - labelW + 60 - PAD_X });
      f.y += lh + 3;
    }
  }
  await tick();
}

// ------------------------------------------------------------------------------------------------ layouts
function orderRows(m: PdfReportModel, cols: ColumnDef[]): RowSpec[] {
  const rows: RowSpec[] = m.orders.map((o) => ({ kind: 'row', cells: cols.map((col) => cellText(col, o)) }));
  if (m.includeTotals) rows.push(...totalsRow(cols, `Total (${m.orders.length} order${m.orders.length === 1 ? '' : 's'})`, (col) => columnTotal(col, m.orders), 'total'));
  return rows;
}

async function renderOrderTable(f: Flow) {
  const t: TableSpec = { cols: f.m.columns, widths: f.m.widths, x: f.x0 };
  await drawTable(f, t, orderRows(f.m, f.m.columns));
}

function* itemRows(m: PdfReportModel, cols: ColumnDef[]): Generator<RowSpec> {
  const entries = flattenItems(m.orders);
  const cell = (col: ColumnDef, e: ItemEntry) => (col.scope === 'item' ? itemCell(col.key, e.item) : orderCell(col.key, e.order));
  const row = (e: ItemEntry): RowSpec => ({ kind: 'row', cells: cols.map((col) => cell(col, e)) });
  if (m.groupItems) {
    for (const g of groupItems(entries) as ItemGroup[]) {
      yield { kind: 'group', label: `${g.title}   —   ${g.orderCount} order${g.orderCount === 1 ? '' : 's'}, ${g.units} unit${g.units === 1 ? '' : 's'}` };
      for (const e of g.entries) yield row(e);
      if (m.includeTotals) yield* totalsRow(cols, 'Product total', (col) => (col.scope === 'item' ? itemColumnTotal(col, g.entries.map((e) => e.item)) : null), 'subtotal');
    }
  } else {
    for (const e of entries) yield row(e);
  }
  if (m.includeTotals) {
    yield* totalsRow(cols, `Total (${entries.length} item line${entries.length === 1 ? '' : 's'})`, (col) => (col.scope === 'item' ? itemColumnTotal(col, entries.map((e) => e.item)) : null), 'total');
  }
}

async function renderItemWise(f: Flow) {
  if (!flattenItems(f.m.orders).length) {
    f.c.text('The selected orders have no item lines.', f.x0, f.y, { size: 9, color: COLOR.muted, width: width(f) });
    f.y += lineHeight(9);
    return;
  }
  const t: TableSpec = { cols: f.m.columns, widths: f.m.widths, x: f.x0 };
  await drawTable(f, t, itemRows(f.m, f.m.columns));
}

const BAND = ['orderNumber', 'date', 'platform', 'platformOrderId'];
const BAND_RIGHT = ['status', 'paymentStatus'];
const MONEY = ['subtotal', 'discount', 'deliveryCharge', 'platformFee', 'total'];

interface Block { band: string[]; bandRight: string; facts: Array<{ label: string; lines: string[] }>; factRows: number[]; itemCols: ColumnDef[]; money: Array<[string, string, boolean]> }

function planBlock(f: Flow, o: PdfOrder, gridCols: number, cellW: number): Block {
  const cols = f.m.columns;
  const has = (k: string) => cols.some((x) => x.key === k);
  const band = BAND.filter(has).map((k) => orderCell(k, o)).filter(Boolean);
  const bandRight = BAND_RIGHT.filter(has).map((k) => orderCell(k, o)).filter(Boolean).join(' · ');
  const factCols = cols.filter((x) => x.scope === 'order' && !BAND.includes(x.key) && !BAND_RIGHT.includes(x.key) && !MONEY.includes(x.key));
  const facts = factCols.map((col) => ({ label: col.label, lines: wrapText(f.c, orderCell(col.key, o) || '-', cellW - 2 * PAD_X, SIZE) }));
  const factRows: number[] = [];
  for (let i = 0; i < facts.length; i += gridCols) {
    const rowFacts = facts.slice(i, i + gridCols);
    factRows.push(lineHeight(6.5) + Math.max(...rowFacts.map((x) => x.lines.length)) * lineHeight(SIZE) + 4);
  }
  const money: Array<[string, string, boolean]> = MONEY.filter(has).map((k) => [cols.find((x) => x.key === k)!.label, orderCell(k, o), k === 'total']);
  return { band, bandRight, facts, factRows, itemCols: cols.filter((x) => x.scope === 'item'), money };
}

async function renderDetailed(f: Flow) {
  const gridCols = width(f) >= 700 ? 3 : 2;
  const gap = 8;
  const cellW = (width(f) - gap * (gridCols - 1)) / gridCols;
  const itemCols = f.m.columns.filter((x) => x.scope === 'item');
  const t: TableSpec = { cols: itemCols, widths: f.m.widths, x: f.x0 };
  const bandH = lineHeight(9) + 2 * PAD_Y + 2;
  const hdr = itemCols.length ? headerLines(f, t) : [];
  const headerH = hdr.length ? Math.max(1, ...hdr.map((l) => l.length)) * lineHeight(HEAD) + 2 * PAD_Y : 0;
  const lh = lineHeight(SIZE);
  let n = 0;

  for (const o of f.m.orders) {
    const b = planBlock(f, o, gridCols, cellW);
    const itemH = itemCols.length ? headerH + Math.max(1, o.items.length) * (lh + 2 * PAD_Y) : 0;
    const moneyH = b.money.length ? b.money.length * (lineHeight(8) + 3) + 6 : 0;
    const blockH = bandH + b.factRows.reduce((a, c2) => a + c2, 0) + 4 + itemH + moneyH + 12;
    // keep a block that fits on one page together; a bigger one starts where band + facts + the first item row fit
    const head = bandH + b.factRows.reduce((a, c2) => a + c2, 0) + 4 + (itemCols.length ? headerH + lh + 2 * PAD_Y : 0);
    if (blockH <= body(f)) { if (f.y + blockH > f.bottom) newPage(f); }
    else if (f.y + head > f.bottom) newPage(f);

    // band
    f.c.rect(f.x0, f.y, width(f), bandH, { fill: COLOR.group, stroke: COLOR.line, lineWidth: 0.5 });
    const rightW = b.bandRight ? Math.min(width(f) * 0.4, f.c.measure(b.bandRight, 8, true) + 4) : 0;
    const leftText = b.band.join('  ·  ') || o.orderNumber;
    const leftW = width(f) - rightW - 2 * PAD_X - 6;
    let left = leftText;
    while (left.length > 1 && f.c.measure(left, 9, true) > leftW) left = `${Array.from(left).slice(0, -2).join('')}…`;
    f.c.text(left, f.x0 + PAD_X, f.y + PAD_Y + 1, { size: 9, bold: true, color: COLOR.text, width: leftW });
    if (b.bandRight) f.c.text(b.bandRight, f.x1 - PAD_X - rightW, f.y + PAD_Y + 1.5, { size: 8, bold: true, color: COLOR.text, align: 'right', width: rightW });
    f.y += bandH;

    // facts grid (customer, delivery, payment method, ... whatever columns were chosen)
    for (let i = 0, r = 0; i < b.facts.length; i += gridCols, r++) {
      b.facts.slice(i, i + gridCols).forEach((fact, k) => {
        const x = f.x0 + k * (cellW + gap) + PAD_X;
        f.c.text(fact.label, x, f.y + 1, { size: 6.5, color: COLOR.muted, width: cellW - 2 * PAD_X });
        fact.lines.forEach((l, li) => { if (l) f.c.text(l, x, f.y + 1 + lineHeight(6.5) + li * lh, { size: SIZE, color: COLOR.text, width: cellW - 2 * PAD_X }); });
      });
      f.y += b.factRows[r];
    }
    f.y += 4;

    // item lines (header repeated if the table runs onto another page)
    if (itemCols.length) {
      const rows: RowSpec[] = o.items.length
        ? o.items.map((it) => ({ kind: 'row', cells: itemCols.map((col) => cellText(col, o, it)) }))
        : [{ kind: 'row', cells: itemCols.map((_, i) => (i === 0 ? 'No item lines' : '')) }];
      await drawTable(f, t, rows);
    }

    // amounts, right-aligned under the items
    if (b.money.length) {
      const boxW = Math.min(210, width(f));
      const x = f.x1 - boxW;
      const mh = lineHeight(8) + 3;
      if (f.y + moneyH > f.bottom) newPage(f);
      f.y += 4;
      for (const [label, value, bold] of b.money) {
        if (bold) f.c.line(x, f.y, f.x1, f.y, { stroke: COLOR.text, lineWidth: 0.6 });
        f.c.text(label, x + PAD_X, f.y + 1.5, { size: 8, bold, color: COLOR.text, width: boxW - 90 });
        f.c.text(value, x + boxW - 90, f.y + 1.5, { size: 8, bold, color: COLOR.text, align: 'right', width: 90 - PAD_X });
        f.y += mh;
      }
      f.y += 2;
    }
    f.y += 8;
    if (++n % 25 === 0) await tick();
  }
}

// ------------------------------------------------------------------------------------------------ footer
function drawFooters(f: Flow) {
  const { c, m } = f;
  forEachPage(c, (i, total) => {
    const h = c.pageHeight();
    const y = h - 24;
    c.line(f.x0, h - 30, f.x1, h - 30, { stroke: COLOR.line, lineWidth: 0.5 });
    const w = width(f);
    const fit = (text: string, maxW: number, bold = false) => {
      let s = text;
      while (s.length > 1 && c.measure(s, 7, bold) > maxW) s = `${Array.from(s).slice(0, -2).join('')}…`;
      return s;
    };
    c.text(fit(m.title, w * 0.36), f.x0, y, { size: 7, color: COLOR.muted, width: w * 0.36 });
    const mid = `Generated ${formatDate(m.generatedAt)}${m.containsInternal ? ' · CONTAINS INTERNAL DATA - do not share' : ''}`;
    c.text(fit(mid, w * 0.44), f.x0 + w * 0.36, y, { size: 7, color: m.containsInternal ? COLOR.warn : COLOR.muted, align: 'center', width: w * 0.44, bold: m.containsInternal });
    c.text(`Page ${i + 1} of ${total}`, f.x0 + w * 0.8, y, { size: 7, color: COLOR.muted, align: 'right', width: w * 0.2 });
  });
}

/** Draws the whole report on the canvas (page 1 must already exist). Resolves with the page count. */
export async function renderReport(c: Canvas, m: PdfReportModel): Promise<{ pages: number }> {
  const f: Flow = { c, m, x0: PAGE_MARGIN.left, x1: c.pageWidth() - PAGE_MARGIN.right, y: PAGE_MARGIN.top, top: PAGE_MARGIN.top, bottom: c.pageHeight() - PAGE_MARGIN.bottom, rows: 0 };
  titleBlock(f, m.orders.length);
  switch (m.layout) {
    case 'COMPACT':
    case 'CUSTOMER_DELIVERY':
      await renderOrderTable(f);
      break;
    case 'DETAILED':
      await renderDetailed(f);
      break;
    case 'ITEM_WISE':
      await renderItemWise(f);
      break;
  }
  await drawSummary(f);
  drawFooters(f);
  return { pages: c.pageCount() };
}
