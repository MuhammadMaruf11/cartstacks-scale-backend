import { OrderStatus, PaymentStatus } from '@prisma/client';

// The one, single business definition of "which order statuses don't count
// as a completed/real sale" — used by every sales/revenue figure across the
// app (DashboardService, ReportsService). Previously this array was
// declared independently in both of those files (and a third, differently
// hardcoded version lived inline in a raw SQL string in
// DashboardService.getRevenueTrend — see the fix note there), which is
// exactly the "different reports quietly using different rules" problem
// this task asked to eliminate. Add a new place, and it must import this.
export const EXCLUDED_FROM_SALES: OrderStatus[] = [
  OrderStatus.CANCELLED,
  OrderStatus.REFUNDED,
  OrderStatus.FAILED_DELIVERY,
  OrderStatus.RETURNED,
];

// BEST SELLING (Prompt 3.4) — which orders contribute to a product's
// "units sold" for the AUTOMATIC best-selling suggestion. Same philosophy as
// above (exclude what clearly is NOT a sale, count everything else), but
// stricter because a returned order's units were not really "sold":
//   • order status  : cancelled, failed delivery, returned, refunded
//   • payment status: refunded, failed
// Defined here (not inside ProductsService) so the upcoming Order Management
// work changes ONE place; a status added later only has to be classified here.
// The suggestion is just a suggestion — admins still choose the final
// `Product.isBestSelling` flag manually.
export const EXCLUDED_FROM_BEST_SELLING: OrderStatus[] = [
  ...EXCLUDED_FROM_SALES,
  OrderStatus.RETURNED,
];

export const EXCLUDED_PAYMENT_FROM_BEST_SELLING: PaymentStatus[] = [
  PaymentStatus.REFUNDED,
  PaymentStatus.FAILED,
];
