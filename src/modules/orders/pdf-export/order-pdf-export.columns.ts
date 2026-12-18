/**
 * 12CD - the column catalogue and the four layouts of the All Orders PDF export. PURE (no Nest, Prisma or pdfkit).
 *
 * ONE registry decides, for the backend validation, the PDF renderer AND the dialog (GET /orders-pdf-export/options serves it):
 *  - which columns exist, how they are labelled / aligned / summed,
 *  - which layout may use which column,
 *  - which columns are INTERNAL (cost price, margin, who created the order, where it was placed from, source link): those need
 *    the separate permission orders.export_internal and are never part of a default selection,
 *  - how a chosen set of columns is fitted into the printable width (and refused, never squeezed unreadable, when it cannot fit).
 */
import { PdfExportError } from './order-pdf-export.errors';

export const PDF_LAYOUTS = ['COMPACT', 'DETAILED', 'ITEM_WISE', 'CUSTOMER_DELIVERY'] as const;
export type PdfLayout = (typeof PDF_LAYOUTS)[number];
export const PDF_ORIENTATIONS = ['portrait', 'landscape'] as const;
export type PdfOrientation = (typeof PDF_ORIENTATIONS)[number];
export const PDF_PAPERS = ['A4', 'A3', 'LETTER', 'LEGAL'] as const;
export type PdfPaper = (typeof PDF_PAPERS)[number];

/** Page size in PDF points (portrait). */
export const PAPER_POINTS: Record<PdfPaper, { width: number; height: number }> = {
  A4: { width: 595.28, height: 841.89 },
  A3: { width: 841.89, height: 1190.55 },
  LETTER: { width: 612, height: 792 },
  LEGAL: { width: 612, height: 1008 },
};
export const PAGE_MARGIN = { left: 28, right: 28, top: 30, bottom: 36 } as const;

export function pageSize(paper: PdfPaper, orientation: PdfOrientation): { width: number; height: number } {
  const p = PAPER_POINTS[paper];
  return orientation === 'landscape' ? { width: p.height, height: p.width } : { width: p.width, height: p.height };
}
export const usableWidth = (paper: PdfPaper, orientation: PdfOrientation) => pageSize(paper, orientation).width - PAGE_MARGIN.left - PAGE_MARGIN.right;

export type ColumnScope = 'order' | 'item';
export type ColumnType = 'text' | 'money' | 'int' | 'date';
export type ColumnGroup = 'Order' | 'Customer' | 'Delivery' | 'Items' | 'Amounts' | 'Status' | 'Internal';

export interface ColumnDef {
  key: string;
  label: string;
  group: ColumnGroup;
  /** 'order' = one value per order; 'item' = one value per order line */
  scope: ColumnScope;
  type: ColumnType;
  align: 'left' | 'right';
  /** narrowest readable width in points (at the table font size) */
  minWidth: number;
  /** share of the spare width this column receives */
  weight: number;
  /** needs orders.export_internal */
  internal?: boolean;
  /** the totals row adds this column up (only where the sum means something) */
  sum?: boolean;
  /** an order-level column that may also appear next to item rows in the item-wise report */
  itemContext?: boolean;
  /** order-level text that merely repeats what the item columns show; not offered in the detailed report */
  aggregate?: boolean;
}

const c = (d: ColumnDef): ColumnDef => d;
const ORDER_COLUMNS: ColumnDef[] = [
  c({ key: 'orderNumber', label: 'Order no.', group: 'Order', scope: 'order', type: 'text', align: 'left', minWidth: 64, weight: 2, itemContext: true }),
  c({ key: 'platform', label: 'Platform', group: 'Order', scope: 'order', type: 'text', align: 'left', minWidth: 46, weight: 1.5, itemContext: true }),
  c({ key: 'platformOrderId', label: 'Platform order ID', group: 'Order', scope: 'order', type: 'text', align: 'left', minWidth: 64, weight: 2, itemContext: true }),
  c({ key: 'date', label: 'Date', group: 'Order', scope: 'order', type: 'date', align: 'left', minWidth: 58, weight: 1.5, itemContext: true }),
  c({ key: 'status', label: 'Order status', group: 'Status', scope: 'order', type: 'text', align: 'left', minWidth: 54, weight: 1.3, itemContext: true }),
  c({ key: 'paymentStatus', label: 'Payment status', group: 'Status', scope: 'order', type: 'text', align: 'left', minWidth: 52, weight: 1.2, itemContext: true }),
  c({ key: 'paymentMethod', label: 'Payment method', group: 'Status', scope: 'order', type: 'text', align: 'left', minWidth: 56, weight: 1.3, itemContext: true }),
  c({ key: 'customerName', label: 'Customer', group: 'Customer', scope: 'order', type: 'text', align: 'left', minWidth: 62, weight: 2.2, itemContext: true }),
  c({ key: 'customerPhone', label: 'Phone', group: 'Customer', scope: 'order', type: 'text', align: 'left', minWidth: 58, weight: 1.5, itemContext: true }),
  c({ key: 'customerEmail', label: 'Email', group: 'Customer', scope: 'order', type: 'text', align: 'left', minWidth: 80, weight: 2 }),
  c({ key: 'address', label: 'Delivery address', group: 'Delivery', scope: 'order', type: 'text', align: 'left', minWidth: 100, weight: 4 }),
  c({ key: 'deliveryZone', label: 'Delivery zone', group: 'Delivery', scope: 'order', type: 'text', align: 'left', minWidth: 54, weight: 1.3, itemContext: true }),
  c({ key: 'courier', label: 'Courier', group: 'Delivery', scope: 'order', type: 'text', align: 'left', minWidth: 46, weight: 1.1 }),
  c({ key: 'trackingNumber', label: 'Tracking no.', group: 'Delivery', scope: 'order', type: 'text', align: 'left', minWidth: 64, weight: 1.6 }),
  c({ key: 'products', label: 'Products', group: 'Items', scope: 'order', type: 'text', align: 'left', minWidth: 110, weight: 4, aggregate: true }),
  c({ key: 'skus', label: 'SKU', group: 'Items', scope: 'order', type: 'text', align: 'left', minWidth: 64, weight: 2, aggregate: true }),
  c({ key: 'variations', label: 'Variation', group: 'Items', scope: 'order', type: 'text', align: 'left', minWidth: 56, weight: 1.5, aggregate: true }),
  c({ key: 'quantity', label: 'Qty', group: 'Items', scope: 'order', type: 'int', align: 'right', minWidth: 26, weight: 0.5, sum: true, aggregate: true }),
  c({ key: 'subtotal', label: 'Subtotal', group: 'Amounts', scope: 'order', type: 'money', align: 'right', minWidth: 48, weight: 1.2, sum: true }),
  c({ key: 'discount', label: 'Discount', group: 'Amounts', scope: 'order', type: 'money', align: 'right', minWidth: 44, weight: 1, sum: true }),
  c({ key: 'deliveryCharge', label: 'Delivery', group: 'Amounts', scope: 'order', type: 'money', align: 'right', minWidth: 44, weight: 1, sum: true }),
  c({ key: 'platformFee', label: 'Platform fee', group: 'Amounts', scope: 'order', type: 'money', align: 'right', minWidth: 46, weight: 1, sum: true }),
  c({ key: 'total', label: 'Total', group: 'Amounts', scope: 'order', type: 'money', align: 'right', minWidth: 52, weight: 1.3, sum: true }),
  // ---- internal: each needs orders.export_internal
  c({ key: 'createdBy', label: 'Created by', group: 'Internal', scope: 'order', type: 'text', align: 'left', minWidth: 56, weight: 1.4, internal: true }),
  c({ key: 'creationChannel', label: 'Created via', group: 'Internal', scope: 'order', type: 'text', align: 'left', minWidth: 52, weight: 1.2, internal: true }),
  c({ key: 'originLocation', label: 'Placed from (approx.)', group: 'Internal', scope: 'order', type: 'text', align: 'left', minWidth: 70, weight: 1.6, internal: true }),
  c({ key: 'sourceUrl', label: 'Source link', group: 'Internal', scope: 'order', type: 'text', align: 'left', minWidth: 90, weight: 2.2, internal: true }),
];

const ITEM_COLUMNS: ColumnDef[] = [
  c({ key: 'itemProduct', label: 'Product', group: 'Items', scope: 'item', type: 'text', align: 'left', minWidth: 110, weight: 4 }),
  c({ key: 'itemSku', label: 'SKU', group: 'Items', scope: 'item', type: 'text', align: 'left', minWidth: 62, weight: 1.8 }),
  c({ key: 'itemVariation', label: 'Variation', group: 'Items', scope: 'item', type: 'text', align: 'left', minWidth: 54, weight: 1.5 }),
  c({ key: 'itemQuantity', label: 'Qty', group: 'Items', scope: 'item', type: 'int', align: 'right', minWidth: 26, weight: 0.5, sum: true }),
  c({ key: 'itemUnitPrice', label: 'Unit price', group: 'Items', scope: 'item', type: 'money', align: 'right', minWidth: 46, weight: 1 }),
  c({ key: 'itemLineTotal', label: 'Line total', group: 'Items', scope: 'item', type: 'money', align: 'right', minWidth: 50, weight: 1.2, sum: true }),
  c({ key: 'itemCostPrice', label: 'Cost price (unit)', group: 'Internal', scope: 'item', type: 'money', align: 'right', minWidth: 52, weight: 1, internal: true }),
  c({ key: 'itemMargin', label: 'Margin', group: 'Internal', scope: 'item', type: 'money', align: 'right', minWidth: 48, weight: 1, internal: true, sum: true }),
];

export const ALL_COLUMNS: readonly ColumnDef[] = [...ORDER_COLUMNS, ...ITEM_COLUMNS];
const BY_KEY = new Map(ALL_COLUMNS.map((x) => [x.key, x]));
export const columnByKey = (key: string): ColumnDef | undefined => BY_KEY.get(key);
export const MAX_COLUMNS = 30;

export interface LayoutInfo {
  id: PdfLayout;
  label: string;
  description: string;
  defaultColumns: string[];
  defaultOrientation: PdfOrientation;
  /** always present, even when the caller did not list it (the detailed report is organised by order number) */
  lockedColumns: string[];
  /** most orders one PDF of this layout may hold */
  maxOrders: number;
}

export const LAYOUTS: Record<PdfLayout, LayoutInfo> = {
  COMPACT: {
    id: 'COMPACT',
    label: 'Compact Order List',
    description: 'One line per order: the quickest way to scan, count and total many orders.',
    defaultColumns: ['orderNumber', 'date', 'platform', 'customerName', 'quantity', 'status', 'paymentStatus', 'total'],
    defaultOrientation: 'portrait',
    lockedColumns: [],
    maxOrders: 5000,
  },
  DETAILED: {
    id: 'DETAILED',
    label: 'Detailed Order Report',
    description: 'One block per order: header facts, every item line and the amounts (subtotal, discount, delivery, fee, total).',
    defaultColumns: [
      'orderNumber', 'date', 'platform', 'platformOrderId', 'customerName', 'customerPhone', 'address', 'status', 'paymentStatus', 'paymentMethod',
      'itemProduct', 'itemSku', 'itemVariation', 'itemQuantity', 'itemUnitPrice', 'itemLineTotal',
      'subtotal', 'discount', 'deliveryCharge', 'platformFee', 'total',
    ],
    defaultOrientation: 'portrait',
    lockedColumns: ['orderNumber'],
    maxOrders: 1500,
  },
  ITEM_WISE: {
    id: 'ITEM_WISE',
    label: 'Product / Item-wise Order Report',
    description: 'One line per ordered item, grouped by product with quantity and amount per product: what to pick, restock or reconcile.',
    defaultColumns: ['orderNumber', 'date', 'platform', 'customerName', 'status', 'itemProduct', 'itemSku', 'itemVariation', 'itemQuantity', 'itemUnitPrice', 'itemLineTotal'],
    defaultOrientation: 'landscape',
    lockedColumns: [],
    maxOrders: 5000,
  },
  CUSTOMER_DELIVERY: {
    id: 'CUSTOMER_DELIVERY',
    label: 'Customer and Delivery Information Report',
    description: 'One line per order with who it goes to and where: a delivery / courier hand-over sheet (includes customer data).',
    defaultColumns: ['orderNumber', 'date', 'customerName', 'customerPhone', 'address', 'deliveryZone', 'paymentMethod', 'paymentStatus', 'total'],
    defaultOrientation: 'landscape',
    lockedColumns: [],
    maxOrders: 5000,
  },
};

/** The columns a layout may use, in catalogue order. */
export function columnsForLayout(layout: PdfLayout): ColumnDef[] {
  switch (layout) {
    case 'COMPACT':
    case 'CUSTOMER_DELIVERY':
      return ORDER_COLUMNS.slice();
    case 'DETAILED':
      return [...ORDER_COLUMNS.filter((x) => !x.aggregate), ...ITEM_COLUMNS];
    case 'ITEM_WISE':
      return [...ORDER_COLUMNS.filter((x) => x.itemContext), ...ITEM_COLUMNS];
  }
}

/**
 * Validates a requested column list for a layout and the caller's rights. An unknown, wrong-layout or internal-without-permission
 * column is REFUSED (never silently dropped, so the printed page always matches what the user asked for). No list = the layout's default.
 */
export function resolveColumns(layout: PdfLayout, requested: readonly string[] | undefined | null, can: { internal: boolean }): { columns: ColumnDef[]; defaulted: boolean; added: string[] } {
  const info = LAYOUTS[layout];
  const allowed = new Map(columnsForLayout(layout).map((x) => [x.key, x]));
  const wanted = requested && requested.length ? Array.from(new Set(requested)) : null;
  const keys = wanted ?? info.defaultColumns.slice();

  const unknown = keys.filter((k) => !BY_KEY.has(k));
  if (unknown.length) throw new PdfExportError(400, 'BAD_COLUMN', `Unknown column${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}`, { columns: unknown });
  const wrong = keys.filter((k) => !allowed.has(k));
  if (wrong.length) throw new PdfExportError(400, 'COLUMN_NOT_IN_LAYOUT', `${wrong.join(', ')} cannot be used in the ${info.label}`, { columns: wrong, layout });
  const forbidden = keys.filter((k) => allowed.get(k)!.internal);
  if (forbidden.length && !can.internal) {
    throw new PdfExportError(403, 'COLUMN_FORBIDDEN', `You do not have permission to export these internal fields: ${forbidden.join(', ')}`, { columns: forbidden, permission: 'orders.export_internal' });
  }
  const added: string[] = [];
  for (const lock of info.lockedColumns) {
    if (!keys.includes(lock)) {
      keys.unshift(lock);
      added.push(lock);
    }
  }
  if (keys.length > MAX_COLUMNS) throw new PdfExportError(400, 'TOO_MANY_COLUMNS', `At most ${MAX_COLUMNS} columns can be exported at once`, { max: MAX_COLUMNS });
  const columns = keys.map((k) => allowed.get(k)!);
  if (layout === 'ITEM_WISE' && !columns.some((x) => x.scope === 'item')) {
    throw new PdfExportError(400, 'NO_ITEM_COLUMNS', 'The item-wise report needs at least one item column (product, SKU, variation, quantity, unit price or line total)');
  }
  return { columns, defaulted: !wanted, added };
}

/**
 * Splits the width over the columns: every column gets at least its minWidth, the rest is shared by weight. Returns widths that add up
 * to exactly `available`. When even the minimums do not fit it throws TOO_WIDE (the caller should use landscape / a larger paper / fewer columns).
 */
export function fitColumns(cols: readonly ColumnDef[], available: number): number[] {
  const need = cols.reduce((s, x) => s + x.minWidth, 0);
  if (need > available + 0.001) {
    throw new PdfExportError(400, 'TOO_WIDE', `These ${cols.length} columns need ${Math.ceil(need)} pt but the page only has ${Math.floor(available)} pt. Choose landscape, a larger paper or fewer columns.`, {
      needed: Math.ceil(need),
      available: Math.floor(available),
    });
  }
  const spare = available - need;
  const totalWeight = cols.reduce((s, x) => s + x.weight, 0) || 1;
  const widths = cols.map((x) => x.minWidth + (spare * x.weight) / totalWeight);
  // absorb the floating point remainder into the widest column so the table is exactly as wide as the page body
  const diff = available - widths.reduce((a, b) => a + b, 0);
  let widest = 0;
  widths.forEach((w, i) => { if (w > widths[widest]) widest = i; });
  if (widths.length) widths[widest] += diff;
  return widths;
}

/** Column groups for the dialog (display order). */
export const COLUMN_GROUP_ORDER: ColumnGroup[] = ['Order', 'Status', 'Customer', 'Delivery', 'Items', 'Amounts', 'Internal'];
