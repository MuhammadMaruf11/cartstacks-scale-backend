// PHASE 12C-A-F1 - server-side invoice list / eligible-order list: query normalisation and Prisma `where` / `orderBy`.
// Pure and dependency free (plain objects, no Prisma import) so it is unit-tested under plain Node. Everything the client
// sends is clamped or whitelisted here; nothing is ever interpolated into SQL (Prisma parameterises every value).

import { orderKindWhere } from '../orders/crud/order-crud.util';
import { BIKUBUY_PLATFORM_KEY, cleanPlatformName, normalizePlatformKey } from '../orders/platform/order-platform.util';

export const INVOICE_LIST_MAX_LIMIT = 100;
export const INVOICE_LIST_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LENGTH = 100;

export const INVOICE_SORT_FIELDS = ['createdAt', 'invoiceNumber', 'orderNumber', 'customerName', 'total', 'paymentStatus'] as const;
export type InvoiceSortField = (typeof INVOICE_SORT_FIELDS)[number];
export const ELIGIBLE_SORT_FIELDS = ['createdAt', 'orderNumber', 'customerName', 'total'] as const;
export type EligibleSortField = (typeof ELIGIBLE_SORT_FIELDS)[number];

export const PAYMENT_STATUSES = ['UNPAID', 'PAID', 'PARTIALLY_PAID', 'REFUNDED', 'FAILED'] as const;
// Statuses an invoice can carry: the ones it is issued in, plus CANCELLED (an invoice issued before the cancel is kept).
export const INVOICE_LIST_ORDER_STATUSES = [
  'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY', 'CANCELLED',
] as const;
/** Statuses an order is invoice-eligible in (same list as INVOICE_ISSUE_STATUSES / print rules; a spec pins the equality). */
export const ELIGIBLE_ORDER_STATUSES = [
  'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY',
] as const;

export interface RawListQuery {
  page?: unknown;
  limit?: unknown;
  search?: unknown;
  paymentStatus?: unknown;
  orderStatus?: unknown;
  platform?: unknown;
  dateFrom?: unknown;
  dateTo?: unknown;
  minTotal?: unknown;
  maxTotal?: unknown;
  sortBy?: unknown;
  sortOrder?: unknown;
}

export interface ListQuery<S extends string> {
  page: number;
  limit: number;
  search: string | null;
  paymentStatus: string | null;
  orderStatus: string | null;
  platform: string | null;
  dateFrom: string | null; // YYYY-MM-DD (Dhaka day)
  dateTo: string | null;
  minTotal: number | null;
  maxTotal: number | null;
  sortBy: S;
  sortOrder: 'asc' | 'desc';
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;

function validYmd(v: unknown): string | null {
  if (typeof v !== 'string' || !YMD.test(v)) return null;
  const d = new Date(`${v}T00:00:00+06:00`);
  if (Number.isNaN(d.getTime())) return null;
  // reject 2026-02-31 style dates that the Date parser would silently roll over
  const [y, m, day] = v.split('-').map(Number);
  const back = new Date(Date.UTC(y, m - 1, day));
  return back.getUTCFullYear() === y && back.getUTCMonth() === m - 1 && back.getUTCDate() === day ? v : null;
}

/** Midnight (00:00) of a Dhaka calendar day. Bangladesh has no DST, so +06:00 is exact. */
export function dhakaDayStart(ymd: string): Date {
  return new Date(`${ymd}T00:00:00+06:00`);
}
/** Start of the day AFTER the given Dhaka day (exclusive upper bound, so `dateTo` is inclusive). */
export function dhakaNextDayStart(ymd: string): Date {
  return new Date(dhakaDayStart(ymd).getTime() + 24 * 60 * 60 * 1000);
}

function positiveNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : null;
}

export function normalizeListQuery<S extends string>(
  raw: RawListQuery | null | undefined,
  sortFields: readonly S[],
  defaultSort: S,
): ListQuery<S> {
  const r = raw ?? {};
  const search = typeof r.search === 'string' ? r.search.trim().replace(/\s+/g, ' ').slice(0, SEARCH_MAX_LENGTH) : '';
  let dateFrom = validYmd(r.dateFrom);
  let dateTo = validYmd(r.dateTo);
  // an inverted range is swapped rather than silently matching nothing
  if (dateFrom && dateTo && dateFrom > dateTo) [dateFrom, dateTo] = [dateTo, dateFrom];
  let minTotal = positiveNumber(r.minTotal);
  let maxTotal = positiveNumber(r.maxTotal);
  if (minTotal !== null && maxTotal !== null && minTotal > maxTotal) [minTotal, maxTotal] = [maxTotal, minTotal];
  return {
    page: Math.max(1, Math.floor(Number(r.page) || 1)),
    limit: Math.min(INVOICE_LIST_MAX_LIMIT, Math.max(1, Math.floor(Number(r.limit) || INVOICE_LIST_DEFAULT_LIMIT))),
    search: search || null,
    paymentStatus: oneOf(r.paymentStatus, PAYMENT_STATUSES),
    orderStatus: oneOf(r.orderStatus, INVOICE_LIST_ORDER_STATUSES),
    platform: typeof r.platform === 'string' && r.platform.trim() ? r.platform.trim().slice(0, 60) : null,
    dateFrom,
    dateTo,
    minTotal,
    maxTotal,
    sortBy: oneOf(r.sortBy, sortFields) ?? defaultSort,
    sortOrder: r.sortOrder === 'asc' ? 'asc' : 'desc',
  };
}

export const normalizeInvoiceListQuery = (raw: RawListQuery | null | undefined) =>
  normalizeListQuery(raw, INVOICE_SORT_FIELDS, 'createdAt');
export const normalizeEligibleListQuery = (raw: RawListQuery | null | undefined) =>
  normalizeListQuery(raw, ELIGIBLE_SORT_FIELDS, 'createdAt');

type Where = Record<string, unknown>;
const contains = (v: string) => ({ contains: v, mode: 'insensitive' as const });

/** Where-clause of the platform filter - the same rules as the order list (Bikubuy = website orders; otherwise platform key or import source). */
export function platformClause(raw: string | null): Where | null {
  if (!raw) return null;
  const key = normalizePlatformKey(raw);
  if (!key) return { id: { in: [] } }; // an unusable platform text matches nothing (never "everything")
  if (key === BIKUBUY_PLATFORM_KEY) return orderKindWhere('WEBSITE') as Where;
  const name = cleanPlatformName(raw);
  return { OR: [{ platform: { is: { key } } }, { importSource: { equals: name, mode: 'insensitive' } }] };
}

/** Order-side search fields (free text). A phone-like search also matches on digits only, so "017 1234" finds "01712-34...". */
export function orderSearchClauses(search: string): Where[] {
  const clauses: Where[] = [
    { orderNumber: contains(search) },
    { externalOrderNumber: contains(search) },
    { platformOrderId: contains(search) },
    { externalOrderId: contains(search) },
    { customerName: contains(search) },
    { customerPhone: contains(search) },
    { customerEmail: contains(search) },
    { trackingNumber: contains(search) },
  ];
  const digits = search.replace(/\D/g, '');
  if (digits.length >= 4 && /^[+\d\s()-]+$/.test(search) && digits !== search) clauses.push({ customerPhone: contains(digits) });
  return clauses;
}

/** Filters shared by both lists, expressed on the ORDER row. */
function orderFilters(q: ListQuery<string>, dateField: 'order' | 'invoice'): { order: Where[]; invoice: Where[] } {
  const order: Where[] = [];
  const invoice: Where[] = [];
  if (q.paymentStatus) order.push({ paymentStatus: q.paymentStatus });
  if (q.orderStatus) order.push({ status: q.orderStatus });
  const p = platformClause(q.platform);
  if (p) order.push(p);
  if (q.minTotal !== null || q.maxTotal !== null) {
    order.push({ total: { ...(q.minTotal !== null ? { gte: q.minTotal } : {}), ...(q.maxTotal !== null ? { lte: q.maxTotal } : {}) } });
  }
  if (q.dateFrom || q.dateTo) {
    const range = {
      ...(q.dateFrom ? { gte: dhakaDayStart(q.dateFrom) } : {}),
      ...(q.dateTo ? { lt: dhakaNextDayStart(q.dateTo) } : {}),
    };
    (dateField === 'order' ? order : invoice).push({ createdAt: range });
  }
  return { order, invoice };
}

/** Where for GET /invoices. Invoices of deleted orders stay out of the operational list (11ED-A rule, unchanged). */
export function buildInvoiceWhere(q: ListQuery<InvoiceSortField>): Where {
  const f = orderFilters(q, 'invoice');
  const and: Where[] = [{ order: { is: { AND: [{ deletedAt: null }, ...f.order] } } }, ...f.invoice];
  if (q.search) {
    and.push({ OR: [{ invoiceNumber: contains(q.search) }, { order: { is: { OR: orderSearchClauses(q.search) } } }] });
  }
  return { AND: and };
}

/** orderBy for GET /invoices. `id` is always the last key so pages never overlap or skip rows when the sort key ties. */
export function buildInvoiceOrderBy(q: ListQuery<InvoiceSortField>): Array<Record<string, unknown>> {
  const d = q.sortOrder;
  const primary: Record<InvoiceSortField, Record<string, unknown>> = {
    createdAt: { createdAt: d },
    invoiceNumber: { invoiceNumber: d },
    orderNumber: { order: { orderNumber: d } },
    customerName: { order: { customerName: d } },
    total: { order: { total: d } },
    paymentStatus: { order: { paymentStatus: d } },
  };
  return [primary[q.sortBy], { id: d }];
}

/** Where for the "generate invoices" picker: live, not offloaded, in an invoice-issuing status, and WITHOUT an invoice yet. */
export function buildEligibleOrdersWhere(q: ListQuery<EligibleSortField>): Where {
  const f = orderFilters(q, 'order');
  const and: Where[] = [
    { deletedAt: null },
    { offloadedAt: null },
    { status: { in: [...ELIGIBLE_ORDER_STATUSES] } },
    { invoice: { is: null } },
    ...f.order,
  ];
  if (q.search) and.push({ OR: orderSearchClauses(q.search) });
  return { AND: and };
}

export function buildEligibleOrderBy(q: ListQuery<EligibleSortField>): Array<Record<string, unknown>> {
  const d = q.sortOrder;
  const key: Record<EligibleSortField, string> = { createdAt: 'createdAt', orderNumber: 'orderNumber', customerName: 'customerName', total: 'total' };
  return [{ [key[q.sortBy]]: d }, { id: d }];
}
