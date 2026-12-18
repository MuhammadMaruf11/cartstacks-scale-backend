// MINI PHASE 00C - Customer Order Count & Order History (Admin Customers). PURE core: no Nest / Prisma imports, so the rules run
// under plain `node --test` against a fake store (customer-orders.test.mjs). customers.service.ts plugs the Prisma store in.
//
// COUNTING RULE (one definition, used by the list, the details header and the history table):
//   An order belongs to a customer ONLY through the real relationship  orders.customerId = users.id.
//   Name / phone / e-mail text is never used here, so two customers sharing a phone or a name can never be merged.
//   Guest orders (customerId NULL) belong to no registered account and are therefore not counted for any customer.
//   Visible orders only - the same rule as All Orders: deletedAt IS NULL and offloadedAt IS NULL.
//   totalOrders     = every visible order of the customer in ANY status (cancelled / returned / refunded / failed stay in the history).
//   completedOrders = visible orders whose status is COMPLETED (shown as "Delivered" in the admin UI).
//   Each order row exists once, so an order can never be counted twice (counts are GROUP BY on orders, not joins to payments/items).

import { summarisePayments } from '../payments/payment-ledger.util';

export const CUSTOMER_LIST_DEFAULT_LIMIT = 20;
export const CUSTOMER_LIST_MAX_LIMIT = 100;
export const ORDERS_DEFAULT_LIMIT = 10;
export const ORDERS_MAX_LIMIT = 100;

export const ORDER_STATUS_VALUES = [
  'PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY',
] as const;
export const PAYMENT_STATUS_VALUES = ['UNPAID', 'PAID', 'PARTIALLY_PAID', 'REFUNDED', 'FAILED'] as const;
const IN_PROGRESS = ['PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED'];

export type CustomerSort = 'createdAt' | 'name' | 'orderCount';

export class CustomersError extends Error {
  readonly code: 'NOT_FOUND' | 'BAD_REQUEST';
  constructor(code: 'NOT_FOUND' | 'BAD_REQUEST', message: string) {
    super(message);
    this.name = 'CustomersError';
    this.code = code;
  }
}

export interface CustomerListQuery {
  page?: number | string;
  limit?: number | string;
  search?: string;
  sortBy?: string;
  sortOrder?: string;
  /** 'true' = only customers with at least one visible order; 'false' = only customers with none. */
  hasOrders?: string;
}

export interface CustomerOrdersQuery {
  page?: number | string;
  limit?: number | string;
  status?: string;
  paymentStatus?: string;
}

export interface CustomerPageArgs {
  search?: string;
  sortBy: CustomerSort;
  sortOrder: 'asc' | 'desc';
  hasOrders?: boolean;
  skip: number;
  take: number;
}

/** What the core needs from the database. Every order query of the Prisma implementation applies the visible-orders rule. */
export interface CustomersStore {
  /** One page of customer ids (role CUSTOMER) in the requested order, plus the filtered total. */
  findCustomerPage(args: CustomerPageArgs): Promise<{ ids: string[]; total: number }>;
  /** Profile rows for the ids (any order). */
  loadProfiles(ids: string[]): Promise<Array<Record<string, any>>>;
  /** ONE aggregate for all ids: visible-order count per customer and status. */
  countByCustomerStatus(ids: string[]): Promise<Array<{ customerId: string; status: string; n: number }>>;
  /** ONE aggregate for all ids: sum of `total` of visible PAID orders per customer (paymentStatus = PAID). */
  paidSpendingByCustomer(ids: string[]): Promise<Array<{ customerId: string; amount: number }>>;
  findCustomer(id: string): Promise<Record<string, any> | null>;
  findOrdersPage(args: { customerId: string; status?: string; paymentStatus?: string; skip: number; take: number }): Promise<{ rows: Array<Record<string, any>>; total: number }>;
}

const clean = (v: unknown, max = 100): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

function positiveInt(v: unknown, fallback: number): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

/** Counts by status -> the numbers the UI shows. Pure; also used for the single-customer summary. */
export function summarizeOrderCounts(byStatus: Record<string, number>) {
  const n = (s: string) => Number(byStatus[s] ?? 0);
  const totalOrders = Object.values(byStatus).reduce((a, b) => a + Number(b || 0), 0);
  return {
    totalOrders,
    completedOrders: n('COMPLETED'),
    inProgressOrders: IN_PROGRESS.reduce((a, s) => a + n(s), 0),
    cancelledOrders: n('CANCELLED'),
    returnedOrders: n('RETURNED'),
    refundedOrders: n('REFUNDED'),
    failedDeliveryOrders: n('FAILED_DELIVERY'),
  };
}

function groupCounts(rows: Array<{ customerId: string; status: string; n: number }>) {
  const map = new Map<string, Record<string, number>>();
  for (const r of rows) {
    const bucket = map.get(r.customerId) ?? {};
    bucket[r.status] = (bucket[r.status] ?? 0) + Number(r.n);
    map.set(r.customerId, bucket);
  }
  return map;
}

/** Escapes % _ \ so a search text is matched literally by LIKE/ILIKE. */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export async function listCustomers(store: CustomersStore, q: CustomerListQuery = {}) {
  const page = positiveInt(q.page, 1);
  const limit = Math.min(CUSTOMER_LIST_MAX_LIMIT, positiveInt(q.limit, CUSTOMER_LIST_DEFAULT_LIMIT));
  const sortBy = clean(q.sortBy, 20) ?? 'createdAt';
  if (!['createdAt', 'name', 'orderCount'].includes(sortBy)) throw new CustomersError('BAD_REQUEST', 'Invalid sortBy');
  const hasOrdersRaw = clean(q.hasOrders, 10)?.toLowerCase();
  if (hasOrdersRaw && hasOrdersRaw !== 'true' && hasOrdersRaw !== 'false') throw new CustomersError('BAD_REQUEST', 'Invalid hasOrders');

  const { ids, total } = await store.findCustomerPage({
    search: clean(q.search, 100),
    sortBy: sortBy as CustomerSort,
    sortOrder: q.sortOrder === 'asc' ? 'asc' : 'desc',
    hasOrders: hasOrdersRaw ? hasOrdersRaw === 'true' : undefined,
    skip: (page - 1) * limit,
    take: limit,
  });

  let data: any[] = [];
  if (ids.length) {
    // constant number of queries per page (profiles + two aggregates), never one per customer
    const [profiles, counts, spending] = await Promise.all([
      store.loadProfiles(ids),
      store.countByCustomerStatus(ids),
      store.paidSpendingByCustomer(ids),
    ]);
    const byId = new Map(profiles.map((p) => [String(p.id), p]));
    const countMap = groupCounts(counts);
    const spendMap = new Map(spending.map((s) => [s.customerId, Number(s.amount)]));
    // keep the order chosen by the page query
    data = ids
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((p: any) => {
        const sum = summarizeOrderCounts(countMap.get(p.id) ?? {});
        return {
          ...p,
          // kept for the existing UI field name; identical to totalOrders
          orderCount: sum.totalOrders,
          totalOrders: sum.totalOrders,
          completedOrders: sum.completedOrders,
          totalSpending: spendMap.get(p.id) ?? 0,
        };
      });
  }
  return { data, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

export async function getCustomer(store: CustomersStore, id: string) {
  const key = clean(id, 120);
  const customer = key ? await store.findCustomer(key) : null;
  if (!customer) throw new CustomersError('NOT_FOUND', 'Customer not found');
  const [counts, spending] = await Promise.all([store.countByCustomerStatus([customer.id]), store.paidSpendingByCustomer([customer.id])]);
  const sum = summarizeOrderCounts(groupCounts(counts).get(customer.id) ?? {});
  return {
    ...customer,
    orderCount: sum.totalOrders,
    ...sum,
    totalSpending: spending[0] ? Number(spending[0].amount) : 0,
  };
}

/** Courier block shown in the history table: null when the order has no courier data at all. */
export function courierOf(o: Record<string, any>) {
  const c = {
    name: o.courierName ?? null,
    consignmentId: o.courierConsignmentId ?? null,
    trackingNumber: o.trackingNumber ?? null,
    trackingUrl: o.trackingUrl ?? null,
    status: o.courierStatus ?? null,
  };
  return Object.values(c).some((v) => v) ? c : null;
}

/** One history row. paid / due come from the shared payment ledger rules (received minus refunded; due never negative). */
export function toHistoryRow(o: Record<string, any>) {
  const ledger = summarisePayments((o.payments ?? []) as any[], o.total);
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    createdAt: o.createdAt,
    status: o.status,
    paymentStatus: o.paymentStatus,
    total: Number(o.total),
    paidAmount: ledger.netCents > 0 ? ledger.netCents / 100 : 0,
    dueAmount: ledger.dueCents / 100,
    courier: courierOf(o),
  };
}

export async function getCustomerOrders(store: CustomersStore, id: string, q: CustomerOrdersQuery = {}) {
  const status = clean(q.status);
  if (status && !(ORDER_STATUS_VALUES as readonly string[]).includes(status)) throw new CustomersError('BAD_REQUEST', 'Invalid status');
  const paymentStatus = clean(q.paymentStatus);
  if (paymentStatus && !(PAYMENT_STATUS_VALUES as readonly string[]).includes(paymentStatus)) {
    throw new CustomersError('BAD_REQUEST', 'Invalid paymentStatus');
  }
  const page = positiveInt(q.page, 1);
  const limit = Math.min(ORDERS_MAX_LIMIT, positiveInt(q.limit, ORDERS_DEFAULT_LIMIT));

  const key = clean(id, 120);
  const customer = key ? await store.findCustomer(key) : null;
  if (!customer) throw new CustomersError('NOT_FOUND', 'Customer not found');

  const { rows, total } = await store.findOrdersPage({ customerId: customer.id, status, paymentStatus, skip: (page - 1) * limit, take: limit });
  return {
    data: rows.map(toHistoryRow),
    meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
}
