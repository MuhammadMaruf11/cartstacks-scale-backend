// Pure accounting classification + sales roll-up (dependency-free, unit-tested).
// Formulas are documented in docs/ACCOUNTING_DESIGN.md — change both together.

/** Orders in these statuses never count as a sale (their value is listed apart). */
export const EXCLUDED_ORDER_STATUSES = ['CANCELLED', 'FAILED_DELIVERY', 'RETURNED', 'REFUNDED'] as const;
export const COMPLETED_STATUS = 'COMPLETED';

export interface SalesRow {
  status: string;
  orders: number;
  gross: string | number; // Σ subtotal
  discounts: string | number; // Σ discountAmount
  couponDiscounts: string | number; // part of discounts on orders that used a coupon
  delivery: string | number;
  fees: string | number; // Σ platformFee on orders whose fee is the historical PLATFORM fee (feeKind <> 'COD')
  codFees?: string | number; // Σ platformFee on orders whose fee is the COD fee (feeKind = 'COD'); absent = 0
  total: string | number;
}

export interface SalesBucket {
  orders: number;
  grossProductAmount: number;
  discounts: number;
  couponDiscounts: number;
  otherDiscounts: number;
  deliveryCharges: number;
  /** historical Platform Fee only (orders with feeKind PLATFORM) - same meaning and same figures as before Mini Phase 11 */
  platformFees: number;
  /** COD fee (1% of product price) on storefront orders with feeKind COD; reported apart, never inside platformFees */
  codFees: number;
  orderValue: number;
  /** goods net of discounts; excludes delivery and every fee */
  netSales: number;
}

const cents = (v: string | number | null | undefined) => Math.round(Number(v ?? 0) * 100);
const fromCents = (c: number) => c / 100;

function emptyAcc() {
  return { orders: 0, gross: 0, disc: 0, coupon: 0, delivery: 0, fees: 0, codFees: 0, total: 0 };
}

function toBucket(a: ReturnType<typeof emptyAcc>): SalesBucket {
  return {
    orders: a.orders,
    grossProductAmount: fromCents(a.gross),
    discounts: fromCents(a.disc),
    couponDiscounts: fromCents(a.coupon),
    otherDiscounts: fromCents(a.disc - a.coupon),
    deliveryCharges: fromCents(a.delivery),
    platformFees: fromCents(a.fees),
    codFees: fromCents(a.codFees),
    orderValue: fromCents(a.total),
    netSales: fromCents(a.gross - a.disc),
  };
}

/** Rolls per-status aggregates into completed / booked / excluded buckets. */
export function buildSalesReport(rows: SalesRow[]) {
  const completed = emptyAcc();
  const booked = emptyAcc();
  const excluded = emptyAcc();
  const excludedByStatus: Record<string, SalesBucket> = {};
  const byStatus: Record<string, number> = {};

  for (const r of rows) {
    const add = (a: ReturnType<typeof emptyAcc>) => {
      a.orders += r.orders;
      a.gross += cents(r.gross);
      a.disc += cents(r.discounts);
      a.coupon += cents(r.couponDiscounts);
      a.delivery += cents(r.delivery);
      a.fees += cents(r.fees);
      a.codFees += cents(r.codFees);
      a.total += cents(r.total);
    };
    byStatus[r.status] = (byStatus[r.status] ?? 0) + r.orders;
    if ((EXCLUDED_ORDER_STATUSES as readonly string[]).includes(r.status)) {
      add(excluded);
      const one = emptyAcc();
      one.orders = r.orders; one.gross = cents(r.gross); one.disc = cents(r.discounts);
      one.coupon = cents(r.couponDiscounts); one.delivery = cents(r.delivery);
      one.fees = cents(r.fees); one.total = cents(r.total);
      excludedByStatus[r.status] = toBucket(one);
    } else {
      add(booked);
      if (r.status === COMPLETED_STATUS) add(completed);
    }
  }
  return {
    completed: toBucket(completed),
    booked: toBucket(booked),
    excluded: toBucket(excluded),
    excludedByStatus,
    ordersByStatus: byStatus,
  };
}
