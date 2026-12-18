/**
 * 12CD - All Orders PDF export: rules and orchestration. Dependency free (no Nest, Prisma or pdfkit): the Nest service is a thin adapter
 * that supplies `PdfExportDeps`, so every rule below runs under plain `node --test` against an in-memory fake.
 *
 * Guarantees
 *  - The orders come from the SAME filter / sort code as the All Orders list (OrdersService.buildListWhere / buildListOrderBy, reached
 *    through deps.findIdsByFilter / deps.sortIds). There is no second query implementation in this feature.
 *  - "All matching the filters" is ONE un-paged id query: the page the user is looking at (page / limit) is not an input at all, so
 *    paging can never drop or repeat an order. The live count is checked against the count the user saw (409 SELECTION_CHANGED).
 *  - Nothing is skipped silently: every requested id is exported or listed with a reason, and a skipped list must be acknowledged.
 *  - Permissions are enforced HERE (orders.view + orders.export; orders.export_internal for internal columns), i.e. on the backend,
 *    whatever the dialog showed, and internal data is not even loaded for a caller without the right.
 *  - Money is summed in integer minor units (paisa), never with floating point.
 */
import { createHash } from 'node:crypto';
import { LAYOUTS, columnByKey, columnsForLayout, fitColumns, pageSize, resolveColumns, usableWidth } from './order-pdf-export.columns';
import type { ColumnDef, PdfLayout, PdfOrientation, PdfPaper } from './order-pdf-export.columns';
import { PDF_LAYOUTS, PDF_ORIENTATIONS, PDF_PAPERS } from './order-pdf-export.columns';
import { PdfExportError } from './order-pdf-export.errors';

export const PREVIEW_MAX_ORDERS = 10;
export const MAX_SELECTED_IDS = 5000;
export const SORT_FIELDS = ['createdAt', 'total', 'orderNumber', 'status'] as const;
export const REVERSING_STATUSES = ['CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY'] as const;

export interface PdfSort { sortBy: (typeof SORT_FIELDS)[number]; sortOrder: 'asc' | 'desc' }

// ------------------------------------------------------------------------------------------------ data shapes
export interface PdfOrderItem {
  productName: string;
  sku: string | null;
  variation: string | null;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  /** unit cost recorded at order time; only filled for callers holding orders.export_internal */
  costMinor: number | null;
}

export interface PdfOrder {
  id: string;
  orderNumber: string;
  createdAt: Date | string;
  platform: string;
  platformOrderId: string | null;
  status: string;
  paymentStatus: string;
  paymentMethod: string | null;
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  address: string;
  deliveryZone: string | null;
  courier: string | null;
  trackingNumber: string | null;
  subtotalMinor: number;
  discountMinor: number;
  deliveryChargeMinor: number;
  platformFeeMinor: number;
  totalMinor: number;
  createdBy: string | null;
  creationChannel: string | null;
  originLocation: string | null;
  sourceUrl: string | null;
  items: PdfOrderItem[];
  deletedAt?: Date | string | null;
  offloadedAt?: Date | string | null;
}

// ------------------------------------------------------------------------------------------------ formatting
/** Integer paisa -> "1,234.50". */
export function formatMoney(minor: number): string {
  const n = Number.isFinite(minor) ? Math.round(minor) : 0;
  const neg = n < 0;
  const abs = Math.abs(n);
  const whole = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${whole}.${String(abs % 100).padStart(2, '0')}`;
}

/** A Prisma Decimal / number / numeric string -> integer paisa (rounded once, here). */
export function toMinor(v: unknown): number {
  const n = Number(v === null || v === undefined ? 0 : typeof v === 'object' ? String(v) : v);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export function formatDate(d: Date | string | number, withTime = true): string {
  const x = new Date(d);
  if (isNaN(x.getTime())) return '';
  const date = x.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Dhaka' });
  return withTime ? `${date} ${x.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Dhaka' })}` : date;
}

export function statusLabel(s: string | null | undefined): string {
  const t = String(s ?? '').trim();
  if (!t) return '';
  const words = t.toLowerCase().split('_').join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Text that goes on a page: control characters removed (newlines kept), bounded, and a cut is shown with an ellipsis, never silent. */
export function cleanText(v: unknown, max = 4000): string {
  const s = String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
  if (s.length <= max) return s;
  return `${Array.from(s).slice(0, Math.max(1, max - 1)).join('')}…`;
}

// ------------------------------------------------------------------------------------------------ cell values
const dash = (s: string | null | undefined) => (s && s.trim() ? s : '');

export function orderCell(key: string, o: PdfOrder): string {
  switch (key) {
    case 'orderNumber': return cleanText(o.orderNumber, 80);
    case 'platform': return cleanText(o.platform, 80);
    case 'platformOrderId': return cleanText(o.platformOrderId, 120);
    case 'date': return formatDate(o.createdAt);
    case 'status': return statusLabel(o.status);
    case 'paymentStatus': return statusLabel(o.paymentStatus);
    case 'paymentMethod': return cleanText(o.paymentMethod, 80);
    case 'customerName': return cleanText(o.customerName, 200);
    case 'customerPhone': return cleanText(o.customerPhone, 40);
    case 'customerEmail': return cleanText(o.customerEmail, 200);
    case 'address': return cleanText(o.address, 1500);
    case 'deliveryZone': return cleanText(o.deliveryZone, 120);
    case 'courier': return cleanText(o.courier, 80);
    case 'trackingNumber': return cleanText(o.trackingNumber, 120);
    case 'products': return o.items.map((i) => `${cleanText(i.productName, 300)} × ${i.quantity}`).join('\n');
    case 'skus': return Array.from(new Set(o.items.map((i) => dash(i.sku)).filter(Boolean))).join(', ');
    case 'variations': return Array.from(new Set(o.items.map((i) => dash(i.variation)).filter(Boolean))).join(', ');
    case 'quantity': return String(unitsOf(o));
    case 'subtotal': return formatMoney(o.subtotalMinor);
    case 'discount': return formatMoney(o.discountMinor);
    case 'deliveryCharge': return formatMoney(o.deliveryChargeMinor);
    case 'platformFee': return formatMoney(o.platformFeeMinor);
    case 'total': return formatMoney(o.totalMinor);
    case 'createdBy': return cleanText(o.createdBy, 120);
    case 'creationChannel': return statusLabel(o.creationChannel);
    case 'originLocation': return cleanText(o.originLocation, 200);
    case 'sourceUrl': return cleanText(o.sourceUrl, 500);
    default: return '';
  }
}

export const unitsOf = (o: PdfOrder) => o.items.reduce((s, i) => s + (Number(i.quantity) || 0), 0);
export const marginOf = (i: PdfOrderItem): number | null => (i.costMinor === null || i.costMinor === undefined ? null : i.lineTotalMinor - i.costMinor * i.quantity);

export function itemCell(key: string, i: PdfOrderItem): string {
  switch (key) {
    case 'itemProduct': return cleanText(i.productName, 400);
    case 'itemSku': return cleanText(i.sku, 120);
    case 'itemVariation': return cleanText(i.variation, 255);
    case 'itemQuantity': return String(i.quantity);
    case 'itemUnitPrice': return formatMoney(i.unitPriceMinor);
    case 'itemLineTotal': return formatMoney(i.lineTotalMinor);
    case 'itemCostPrice': return i.costMinor === null || i.costMinor === undefined ? '—' : formatMoney(i.costMinor);
    case 'itemMargin': { const m = marginOf(i); return m === null ? '—' : formatMoney(m); }
    default: return '';
  }
}

/** The value of any column for an order (order columns) or for one of its lines (item columns). */
export function cellText(col: ColumnDef, o: PdfOrder, item?: PdfOrderItem): string {
  return col.scope === 'item' ? (item ? itemCell(col.key, item) : '') : orderCell(col.key, o);
}

// ------------------------------------------------------------------------------------------------ totals
export interface PdfTotals {
  orderCount: number;
  lineCount: number;
  unitCount: number;
  subtotalMinor: number;
  discountMinor: number;
  deliveryChargeMinor: number;
  platformFeeMinor: number;
  totalMinor: number;
  /** margin of the lines that have a recorded cost; itemsWithoutCost says how many lines are not in it */
  marginMinor: number;
  itemsWithoutCost: number;
  /** orders that were not cancelled / returned / refunded / failed */
  activeCount: number;
  activeTotalMinor: number;
  byStatus: Array<{ status: string; count: number; totalMinor: number }>;
}

export function computeTotals(orders: readonly PdfOrder[]): PdfTotals {
  const t: PdfTotals = {
    orderCount: 0, lineCount: 0, unitCount: 0, subtotalMinor: 0, discountMinor: 0, deliveryChargeMinor: 0, platformFeeMinor: 0, totalMinor: 0,
    marginMinor: 0, itemsWithoutCost: 0, activeCount: 0, activeTotalMinor: 0, byStatus: [],
  };
  const st = new Map<string, { status: string; count: number; totalMinor: number }>();
  for (const o of orders) {
    t.orderCount += 1;
    t.lineCount += o.items.length;
    t.subtotalMinor += o.subtotalMinor;
    t.discountMinor += o.discountMinor;
    t.deliveryChargeMinor += o.deliveryChargeMinor;
    t.platformFeeMinor += o.platformFeeMinor;
    t.totalMinor += o.totalMinor;
    for (const i of o.items) {
      t.unitCount += Number(i.quantity) || 0;
      const m = marginOf(i);
      if (m === null) t.itemsWithoutCost += 1;
      else t.marginMinor += m;
    }
    if (!(REVERSING_STATUSES as readonly string[]).includes(o.status)) {
      t.activeCount += 1;
      t.activeTotalMinor += o.totalMinor;
    }
    const s = st.get(o.status) ?? { status: o.status, count: 0, totalMinor: 0 };
    s.count += 1;
    s.totalMinor += o.totalMinor;
    st.set(o.status, s);
  }
  t.byStatus = Array.from(st.values()).sort((a, b) => b.count - a.count || (a.status < b.status ? -1 : 1));
  return t;
}

/** The totals-row value of one column over a set of (order, line) entries / orders, as text; null when the column is not summed. */
export function columnTotal(col: ColumnDef, orders: readonly PdfOrder[]): string | null {
  if (!col.sum) return null;
  switch (col.key) {
    case 'quantity': return String(orders.reduce((s, o) => s + unitsOf(o), 0));
    case 'subtotal': return formatMoney(orders.reduce((s, o) => s + o.subtotalMinor, 0));
    case 'discount': return formatMoney(orders.reduce((s, o) => s + o.discountMinor, 0));
    case 'deliveryCharge': return formatMoney(orders.reduce((s, o) => s + o.deliveryChargeMinor, 0));
    case 'platformFee': return formatMoney(orders.reduce((s, o) => s + o.platformFeeMinor, 0));
    case 'total': return formatMoney(orders.reduce((s, o) => s + o.totalMinor, 0));
    default: return itemColumnTotal(col, orders.flatMap((o) => o.items));
  }
}

export function itemColumnTotal(col: ColumnDef, items: readonly PdfOrderItem[]): string | null {
  if (!col.sum) return null;
  switch (col.key) {
    case 'itemQuantity': return String(items.reduce((s, i) => s + (Number(i.quantity) || 0), 0));
    case 'itemLineTotal': return formatMoney(items.reduce((s, i) => s + i.lineTotalMinor, 0));
    case 'itemMargin': return formatMoney(items.reduce((s, i) => s + (marginOf(i) ?? 0), 0));
    default: return null;
  }
}

// ------------------------------------------------------------------------------------------------ item-wise grouping
export interface ItemEntry { order: PdfOrder; item: PdfOrderItem }
export interface ItemGroup { key: string; title: string; entries: ItemEntry[]; orderCount: number; units: number; lineTotalMinor: number }

export const flattenItems = (orders: readonly PdfOrder[]): ItemEntry[] => orders.flatMap((order) => order.items.map((item) => ({ order, item })));

/** Groups lines by product (SKU + name + variation). Groups are alphabetical; lines keep the list order inside a group. */
export function groupItems(entries: readonly ItemEntry[]): ItemGroup[] {
  const map = new Map<string, ItemGroup>();
  for (const e of entries) {
    const key = [e.item.sku ?? '', e.item.productName, e.item.variation ?? ''].map((x) => x.trim().toLowerCase()).join('\u0001');
    let g = map.get(key);
    if (!g) {
      const parts = [cleanText(e.item.productName, 200), e.item.variation ? cleanText(e.item.variation, 100) : '', e.item.sku ? `SKU ${cleanText(e.item.sku, 80)}` : ''].filter(Boolean);
      g = { key, title: parts.join(' · '), entries: [], orderCount: 0, units: 0, lineTotalMinor: 0 };
      map.set(key, g);
    }
    g.entries.push(e);
    g.units += Number(e.item.quantity) || 0;
    g.lineTotalMinor += e.item.lineTotalMinor;
  }
  for (const g of map.values()) g.orderCount = new Set(g.entries.map((e) => e.order.id)).size;
  return Array.from(map.values()).sort((a, b) => (a.title.toLowerCase() < b.title.toLowerCase() ? -1 : a.title.toLowerCase() > b.title.toLowerCase() ? 1 : a.key < b.key ? -1 : 1));
}

// ------------------------------------------------------------------------------------------------ request
export interface PdfExportFilter {
  search?: string; status?: string; paymentStatus?: string; paymentMethod?: string; source?: string; sourcePlatform?: string;
  platform?: string; sku?: string; dateFrom?: string; dateTo?: string;
}

export interface PdfExportRequest {
  /** the selected orders (ids). Exactly one of ids / filter. */
  ids?: string[];
  /** everything matching the current All Orders filters (not just the visible page) */
  filter?: PdfExportFilter;
  /** the matching count the user saw; a different live count is refused with 409 SELECTION_CHANGED */
  expectedTotal?: number;
  layout: PdfLayout;
  orientation?: PdfOrientation;
  paper?: PdfPaper;
  columns?: string[];
  title?: string;
  /** item-wise report: group the lines by product (default true) */
  groupItems?: boolean;
  /** totals row and summary block (default true) */
  includeTotals?: boolean;
  /** the list's sort, so the PDF lists orders as the list shows them */
  sortBy?: string;
  sortOrder?: string;
  /** PRINT: the same PDF, opened inline for printing */
  intent?: 'DOWNLOAD' | 'PRINT';
  requestId?: string;
  acknowledgeSkipped?: boolean;
}

export type PdfProblemCode = 'NOT_FOUND' | 'ORDER_DELETED' | 'ORDER_OFFLOADED';
export interface PdfProblem { id: string; orderNumber: string | null; code: PdfProblemCode; reason: string }
const PROBLEM_TEXT: Record<PdfProblemCode, string> = {
  NOT_FOUND: 'The order no longer exists.',
  ORDER_DELETED: 'The order is in Deleted Orders.',
  ORDER_OFFLOADED: 'The order was offloaded to a package; restore it first.',
};

export interface PdfSelection {
  mode: 'ids' | 'filter';
  ids: string[];
  duplicatesIgnored: number;
  filter: Record<string, unknown>;
  sort: PdfSort;
}

export function normalizeSort(sortBy?: string, sortOrder?: string): PdfSort {
  return { sortBy: (SORT_FIELDS as readonly string[]).includes(sortBy as string) ? (sortBy as PdfSort['sortBy']) : 'createdAt', sortOrder: sortOrder === 'asc' ? 'asc' : 'desc' };
}

/** Exactly one of ids / filter; ids are de-duplicated (counted) and bounded. */
export function normalizeSelection(req: PdfExportRequest): PdfSelection {
  const hasIds = Array.isArray(req.ids);
  const hasFilter = !!req.filter && typeof req.filter === 'object';
  if (hasIds === hasFilter) throw new PdfExportError(400, 'BAD_SELECTION', 'Send either the selected order ids or the filters to export, not both and not neither.');
  const sort = normalizeSort(req.sortBy, req.sortOrder);
  if (hasIds) {
    const raw = (req.ids as unknown[]).map((x) => String(x ?? '').trim()).filter(Boolean);
    if (raw.length === 0) throw new PdfExportError(400, 'EMPTY_SELECTION', 'Select at least one order to export.');
    const ids = Array.from(new Set(raw));
    if (ids.length > MAX_SELECTED_IDS) throw new PdfExportError(400, 'TOO_MANY', `${ids.length} orders selected; one export holds at most ${MAX_SELECTED_IDS}.`, { max: MAX_SELECTED_IDS });
    return { mode: 'ids', ids, duplicatesIgnored: raw.length - ids.length, filter: {}, sort };
  }
  const filter: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(req.filter as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && !v.trim()) continue;
    filter[k] = typeof v === 'string' ? v.trim() : v;
  }
  return { mode: 'filter', ids: [], duplicatesIgnored: 0, filter, sort };
}

export interface ResolvedOptions { layout: PdfLayout; orientation: PdfOrientation; paper: PdfPaper; columns: ColumnDef[]; widths: number[]; title: string; groupItems: boolean; includeTotals: boolean; addedColumns: string[] }

/** Validates layout / paper / orientation / columns against the caller's rights and the page width. */
export function resolveOptions(req: PdfExportRequest, can: { internal: boolean }): ResolvedOptions {
  if (!(PDF_LAYOUTS as readonly string[]).includes(req.layout)) throw new PdfExportError(400, 'BAD_LAYOUT', 'Unknown layout');
  if (req.orientation !== undefined && !(PDF_ORIENTATIONS as readonly string[]).includes(req.orientation)) throw new PdfExportError(400, 'BAD_ORIENTATION', 'Orientation must be portrait or landscape');
  if (req.paper !== undefined && !(PDF_PAPERS as readonly string[]).includes(req.paper)) throw new PdfExportError(400, 'BAD_PAPER', 'Unknown paper size');
  const info = LAYOUTS[req.layout];
  const orientation = req.orientation ?? info.defaultOrientation;
  const paper = req.paper ?? 'A4';
  const { columns, added } = resolveColumns(req.layout, req.columns, can);
  // the table layouts need the columns to fit the page; the detailed report fits its ITEM columns (the rest is laid out as facts / amounts)
  const tableCols = req.layout === 'DETAILED' ? columns.filter((x) => x.scope === 'item') : columns;
  const widths = tableCols.length ? fitColumns(tableCols, usableWidth(paper, orientation)) : [];
  const title = cleanText(req.title, 120).replace(/\n/g, ' ') || info.label;
  return { layout: req.layout, orientation, paper, columns, widths, title, groupItems: req.groupItems !== false, includeTotals: req.includeTotals !== false, addedColumns: added };
}

// ------------------------------------------------------------------------------------------------ report model
export interface PdfReportModel {
  title: string;
  layout: PdfLayout;
  orientation: PdfOrientation;
  paper: PdfPaper;
  columns: ColumnDef[];
  widths: number[];
  orders: PdfOrder[];
  totals: PdfTotals;
  filterLines: string[];
  generatedAt: Date;
  generatedBy: string | null;
  groupItems: boolean;
  includeTotals: boolean;
  /** shown on every page footer when the PDF carries internal fields */
  containsInternal: boolean;
  /** preview: only the first orders are drawn; says so in the header */
  previewNote: string | null;
  /** orders in the matching set / selection, for the header ("N orders") */
  matchingTotal: number;
}

const FILTER_LABEL: Array<[keyof PdfExportFilter, string]> = [
  ['search', 'Search'], ['status', 'Status'], ['paymentStatus', 'Payment status'], ['paymentMethod', 'Payment method'], ['source', 'Created'],
  ['sourcePlatform', 'Sales channel'], ['platform', 'Platform'], ['sku', 'SKU'],
];
const SORT_LABEL: Record<PdfSort['sortBy'], [string, string, string]> = {
  createdAt: ['Date', 'oldest first', 'newest first'],
  total: ['Total', 'lowest first', 'highest first'],
  orderNumber: ['Order number', 'ascending', 'descending'],
  status: ['Status', 'ascending', 'descending'],
};
const dayOf = (s: unknown) => { const t = String(s ?? ''); return /^\d{4}-\d{2}-\d{2}/.test(t) ? formatDate(`${t.slice(0, 10)}T12:00:00+06:00`, false) : t; };

/** What the filter summary on the PDF says: the filters that produced the list, or the number of selected orders. */
export function describeSelection(sel: PdfSelection, matching: number): string[] {
  const lines: string[] = [];
  if (sel.mode === 'ids') {
    lines.push(`Selection: ${sel.ids.length} order${sel.ids.length === 1 ? '' : 's'} chosen in All Orders`);
  } else {
    const parts: string[] = [];
    for (const [k, label] of FILTER_LABEL) {
      const v = sel.filter[k];
      if (typeof v === 'string' && v) parts.push(`${label}: ${k === 'status' || k === 'paymentStatus' ? statusLabel(v) : cleanText(v, 100)}`);
    }
    const from = sel.filter.dateFrom, to = sel.filter.dateTo;
    if (from || to) parts.push(`Date: ${from ? dayOf(from) : 'any'} to ${to ? dayOf(to) : 'any'}`);
    lines.push(parts.length ? `Filters: ${parts.join('  |  ')}` : 'Filters: none (every order)');
    lines.push(`Matching orders: ${matching}`);
  }
  const [name, asc, desc] = SORT_LABEL[sel.sort.sortBy];
  lines.push(`Sorted by: ${name} (${sel.sort.sortOrder === 'asc' ? asc : desc})`);
  return lines;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
export function exportFilename(layout: PdfLayout, now: Date): string {
  const dhaka = new Date(now.getTime() + 6 * 3600_000);
  const stamp = `${dhaka.getUTCFullYear()}${pad2(dhaka.getUTCMonth() + 1)}${pad2(dhaka.getUTCDate())}-${pad2(dhaka.getUTCHours())}${pad2(dhaka.getUTCMinutes())}`;
  return `orders-${layout.toLowerCase().replace(/_/g, '-')}-${stamp}.pdf`;
}

// ------------------------------------------------------------------------------------------------ guard
/** Single flight per user + selection, and a cap on heavy exports running at once (process-wide). */
export class PdfExportGuard {
  private readonly inFlight = new Set<string>();
  private readonly maxConcurrent: number;
  constructor(maxConcurrent = 3) {
    this.maxConcurrent = maxConcurrent;
  }
  acquire(key: string): () => void {
    if (this.inFlight.has(key)) throw new PdfExportError(409, 'EXPORT_IN_PROGRESS', 'This export is already running. Wait for it to finish instead of starting it again.');
    if (this.inFlight.size >= this.maxConcurrent) throw new PdfExportError(429, 'EXPORT_BUSY', 'The server is busy with other order PDF exports. Please try again in a moment.');
    this.inFlight.add(key);
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.inFlight.delete(key);
      }
    };
  }
  get active() { return this.inFlight.size; }
}

export function guardKey(actorId: string | null, req: PdfExportRequest, sel: PdfSelection): string {
  const body = { a: actorId, l: req.layout, o: req.orientation, p: req.paper, c: req.columns, t: req.title, g: req.groupItems, i: req.includeTotals, s: sel.sort, m: sel.mode, ids: [...sel.ids].sort(), f: sel.filter };
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

// ------------------------------------------------------------------------------------------------ orchestration
export interface PdfExportDeps {
  hasPermission(key: string): Promise<boolean>;
  /** every live order id matching the All Orders filters, in the list's order; refuses (PdfExportError TOO_MANY) past `cap` */
  findIdsByFilter(filter: Record<string, unknown>, sort: PdfSort, cap: number): Promise<{ ids: string[]; total: number }>;
  /** the selected ids that exist (deleted and offloaded ones included), in the list's sort order; unknown ids are absent */
  sortIds(ids: string[], sort: PdfSort): Promise<string[]>;
  /** orders by id, any state, with only the data the chosen columns need (internal data only when `internal`) */
  loadOrders(ids: string[], need: { columns: string[]; internal: boolean }): Promise<PdfOrder[]>;
  render(model: PdfReportModel): Promise<Buffer>;
  audit(entry: Record<string, unknown>): Promise<void>;
  actorName(): Promise<string | null>;
  now(): Date;
}

export interface PdfExportContext { actorId: string | null; guard: PdfExportGuard }

export interface PdfCheckResult {
  mode: 'ids' | 'filter';
  layout: PdfLayout;
  requested: number;
  matching: number;
  exportable: number;
  skipped: number;
  duplicatesIgnored: number;
  problems: PdfProblem[];
  selectionChanged: boolean;
  maxOrders: number;
  columns: string[];
  orientation: PdfOrientation;
  paper: PdfPaper;
}

export interface PdfExportResult {
  buffer: Buffer;
  filename: string;
  contentType: 'application/pdf';
  inline: boolean;
  summary: { mode: 'ids' | 'filter'; layout: PdfLayout; requested: number; included: number; skipped: number; duplicatesIgnored: number; lines: number; preview: boolean };
}

async function authorize(ctx: PdfExportContext, deps: PdfExportDeps) {
  if (!ctx.actorId) throw new PdfExportError(403, 'NO_PERMISSION', 'You must be signed in to export orders.');
  const [view, exp, internal] = await Promise.all([deps.hasPermission('orders.view'), deps.hasPermission('orders.export'), deps.hasPermission('orders.export_internal')]);
  const missing = [!view && 'orders.view', !exp && 'orders.export'].filter(Boolean) as string[];
  if (missing.length) throw new PdfExportError(403, 'NO_PERMISSION', `Exporting orders needs: ${missing.join(', ')}.`, { missing });
  return { internal };
}

interface Resolved { sel: PdfSelection; opts: ResolvedOptions; orders: PdfOrder[]; problems: PdfProblem[]; matching: number; selectionChanged: boolean; requested: number; internal: boolean }

async function resolve(req: PdfExportRequest, ctx: PdfExportContext, deps: PdfExportDeps, load: boolean, limit?: number, soft = false): Promise<Resolved> {
  const { internal } = await authorize(ctx, deps);
  const opts = resolveOptions(req, { internal });
  const sel = normalizeSelection(req);
  const cap = LAYOUTS[opts.layout].maxOrders;
  const problems: PdfProblem[] = [];
  let orderedIds: string[];
  let matching: number;
  let selectionChanged = false;

  if (sel.mode === 'filter') {
    const r = await deps.findIdsByFilter(sel.filter, sel.sort, cap);
    orderedIds = r.ids;
    matching = r.total;
    if (r.ids.length !== r.total) throw new PdfExportError(500, 'INCONSISTENT_SELECTION', 'The matching count and the matching ids disagree; nothing was exported.');
    if (new Set(r.ids).size !== r.ids.length) throw new PdfExportError(500, 'INCONSISTENT_SELECTION', 'The matching ids contain a repeated order; nothing was exported.');
    if (typeof req.expectedTotal === 'number' && req.expectedTotal !== r.total) {
      selectionChanged = true;
      // the dry run REPORTS the change (the dialog offers the new count); the real export refuses
      if (!soft) throw new PdfExportError(409, 'SELECTION_CHANGED', `The number of matching orders changed from ${req.expectedTotal} to ${r.total} since you opened the list. Review it and export again.`, { expected: req.expectedTotal, actual: r.total });
    }
  } else {
    if (sel.ids.length > cap) throw new PdfExportError(400, 'TOO_MANY', `${sel.ids.length} orders selected; the ${LAYOUTS[opts.layout].label} holds at most ${cap}. Narrow the selection or use the Compact Order List.`, { max: cap });
    orderedIds = await deps.sortIds(sel.ids, sel.sort);
    matching = sel.ids.length;
    const found = new Set(orderedIds);
    for (const id of sel.ids) if (!found.has(id)) problems.push({ id, orderNumber: null, code: 'NOT_FOUND', reason: PROBLEM_TEXT.NOT_FOUND });
  }

  let orders: PdfOrder[] = [];
  if (orderedIds.length && (load || sel.mode === 'ids')) {
    const slice = limit !== undefined ? orderedIds.slice(0, limit) : orderedIds;
    const loaded = await deps.loadOrders(slice, { columns: opts.columns.map((x) => x.key), internal });
    const byId = new Map(loaded.map((o) => [o.id, o]));
    for (const id of slice) {
      const o = byId.get(id);
      if (!o) { problems.push({ id, orderNumber: null, code: 'NOT_FOUND', reason: PROBLEM_TEXT.NOT_FOUND }); continue; }
      if (o.deletedAt) { problems.push({ id, orderNumber: o.orderNumber, code: 'ORDER_DELETED', reason: PROBLEM_TEXT.ORDER_DELETED }); continue; }
      if (o.offloadedAt) { problems.push({ id, orderNumber: o.orderNumber, code: 'ORDER_OFFLOADED', reason: PROBLEM_TEXT.ORDER_OFFLOADED }); continue; }
      orders.push(o);
    }
    // a preview of an id selection only classifies what it draws; the rest of the problems come from the full check
    if (limit !== undefined) orders = orders.slice(0, limit);
  }
  return { sel, opts, orders, problems, matching, selectionChanged, requested: sel.mode === 'ids' ? sel.ids.length : matching, internal };
}

/** Dry run: what the selection holds, which orders cannot be exported, and why. Writes nothing. */
export async function checkPdfExport(req: PdfExportRequest, ctx: PdfExportContext, deps: PdfExportDeps): Promise<PdfCheckResult> {
  // a filter selection is resolved to ids only (the live count): loading thousands of orders just to count them would make every
  // change of layout in the dialog expensive. The real export classifies each order it loads.
  const r = await resolve(req, ctx, deps, false, undefined, true);
  const exportable = r.sel.mode === 'filter' ? r.matching : r.orders.length;
  return {
    mode: r.sel.mode, layout: r.opts.layout, requested: r.requested, matching: r.matching, exportable, skipped: r.problems.length,
    duplicatesIgnored: r.sel.duplicatesIgnored, problems: r.problems, selectionChanged: r.selectionChanged, maxOrders: LAYOUTS[r.opts.layout].maxOrders,
    columns: r.opts.columns.map((x) => x.key), orientation: r.opts.orientation, paper: r.opts.paper,
  };
}

export async function runPdfExport(req: PdfExportRequest, ctx: PdfExportContext, deps: PdfExportDeps, run: { preview?: boolean } = {}): Promise<PdfExportResult> {
  // validate + authorize BEFORE taking the single-flight slot, so a refused request never blocks the next click
  const { internal } = await authorize(ctx, deps);
  const sel0 = normalizeSelection(req);
  const release = ctx.guard.acquire(guardKey(ctx.actorId, req, sel0));
  try {
    const preview = !!run.preview;
    const r = await resolve(req, ctx, deps, true, preview ? PREVIEW_MAX_ORDERS : undefined);
    if (r.problems.length && !req.acknowledgeSkipped && !preview) {
      throw new PdfExportError(409, 'PROBLEMS_UNACKNOWLEDGED', `${r.problems.length} order${r.problems.length === 1 ? '' : 's'} cannot be exported. Review the list and confirm to export the rest.`, { problems: r.problems });
    }
    if (r.orders.length === 0) throw new PdfExportError(400, 'NOTHING_TO_EXPORT', 'No order in this selection can be exported.', { problems: r.problems });

    const now = deps.now();
    const generatedBy = await deps.actorName();
    const shown = r.orders;
    const model: PdfReportModel = {
      title: r.opts.title, layout: r.opts.layout, orientation: r.opts.orientation, paper: r.opts.paper, columns: r.opts.columns, widths: r.opts.widths,
      orders: shown, totals: computeTotals(shown), filterLines: describeSelection(r.sel, r.matching), generatedAt: now, generatedBy,
      groupItems: r.opts.groupItems, includeTotals: r.opts.includeTotals && !preview,
      containsInternal: internal && r.opts.columns.some((x) => x.internal),
      previewNote: preview ? `PREVIEW: the first ${shown.length} of ${r.matching} order${r.matching === 1 ? '' : 's'}, in the chosen layout. Totals are left out.` : null,
      matchingTotal: r.matching,
    };
    const buffer = await deps.render(model);
    if (!buffer || buffer.length < 5 || buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw new PdfExportError(500, 'RENDER_FAILED', 'The PDF could not be created.');

    try {
      await deps.audit({
        actorId: ctx.actorId,
        action: preview ? 'orders.pdf_export_preview' : 'orders.pdf_export',
        module: 'orders',
        entityId: null,
        after: {
          mode: r.sel.mode, layout: r.opts.layout, paper: r.opts.paper, orientation: r.opts.orientation, intent: req.intent ?? 'DOWNLOAD',
          requested: r.requested, included: shown.length, skipped: r.problems.length,
          columns: r.opts.columns.map((x) => x.key), internalColumns: r.opts.columns.filter((x) => x.internal).map((x) => x.key),
          // filter KEYS only: a search text can be a customer's phone number
          filterKeys: r.sel.mode === 'filter' ? Object.keys(r.sel.filter) : undefined,
          requestId: req.requestId ?? null,
        },
      });
    } catch {
      // best effort, like every other audit write: a missing audit row must not lose the user's export
    }
    const lines = shown.reduce((s, o) => s + o.items.length, 0);
    return {
      buffer,
      filename: (preview ? 'preview-' : '') + exportFilename(r.opts.layout, now),
      contentType: 'application/pdf',
      inline: preview || req.intent === 'PRINT',
      summary: { mode: r.sel.mode, layout: r.opts.layout, requested: r.requested, included: shown.length, skipped: r.problems.length, duplicatesIgnored: r.sel.duplicatesIgnored, lines, preview },
    };
  } finally {
    release();
  }
}

// ------------------------------------------------------------------------------------------------ options served to the dialog
export interface PdfOptionsPayload {
  layouts: Array<{ id: PdfLayout; label: string; description: string; defaultColumns: string[]; lockedColumns: string[]; defaultOrientation: PdfOrientation; maxOrders: number; columns: Array<Pick<ColumnDef, 'key' | 'label' | 'group' | 'minWidth' | 'internal'>> }>;
  papers: PdfPaper[];
  orientations: PdfOrientation[];
  /** printable width in points per paper / orientation, so the dialog can warn before the server refuses */
  usable: Record<string, number>;
  maxSelectedIds: number;
  previewMaxOrders: number;
  canExportInternal: boolean;
}

export function buildOptions(can: { internal: boolean }): PdfOptionsPayload {
  const usable: Record<string, number> = {};
  for (const p of PDF_PAPERS) for (const o of PDF_ORIENTATIONS) usable[`${p}:${o}`] = Math.floor(usableWidth(p, o));
  return {
    layouts: PDF_LAYOUTS.map((id) => ({
      id, label: LAYOUTS[id].label, description: LAYOUTS[id].description, defaultColumns: LAYOUTS[id].defaultColumns, lockedColumns: LAYOUTS[id].lockedColumns,
      defaultOrientation: LAYOUTS[id].defaultOrientation, maxOrders: LAYOUTS[id].maxOrders,
      // internal columns are not even listed for a caller without the right
      columns: columnsForLayout(id).filter((x) => can.internal || !x.internal).map((x) => ({ key: x.key, label: x.label, group: x.group, minWidth: x.minWidth, internal: x.internal })),
    })),
    papers: [...PDF_PAPERS], orientations: [...PDF_ORIENTATIONS], usable, maxSelectedIds: MAX_SELECTED_IDS, previewMaxOrders: PREVIEW_MAX_ORDERS, canExportInternal: can.internal,
  };
}

export { columnByKey, pageSize };
