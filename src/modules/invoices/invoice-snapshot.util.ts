import { OrderStatus } from '@prisma/client';

// An invoice is issued when the order is CONFIRMED and is then kept for the
// life of the order. Statuses from which an invoice may legitimately exist /
// be issued (lazily, for orders that were confirmed before this behaviour
// shipped). PENDING never gets one; CANCELLED only keeps one it already had
// (we cannot tell from the status alone whether a cancelled order was ever
// confirmed, so a missing invoice is never created for it).
export const INVOICE_ISSUE_STATUSES: OrderStatus[] = [
  OrderStatus.CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.READY_TO_SHIP,
  OrderStatus.SHIPPED,
  OrderStatus.COMPLETED,
  OrderStatus.RETURNED,
  OrderStatus.REFUNDED,
  OrderStatus.FAILED_DELIVERY,
];

// 12C-A-F3: number generation + collision-safe issuing live in invoice-issue.core.ts (crypto-random, ON CONFLICT DO NOTHING).
export { generateInvoiceNumber } from './invoice-issue.core';

// The snapshot types / builder / overlay live in invoice-snapshot.core.ts (dependency free); re-exported so every existing
// import keeps working.
export * from './invoice-snapshot.core';
