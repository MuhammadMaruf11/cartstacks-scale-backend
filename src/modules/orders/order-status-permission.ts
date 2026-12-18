// Type-only import: keeps this map loadable without the Prisma runtime (plain-Node tests use the real table).
import type { OrderStatus } from '@prisma/client';

// Permission required to move an order TO a given status (any status not listed
// needs 'orders.process'). Single source of truth for OrdersService.updateStatus
// and OrdersBulkService. Moved here from orders.service.ts, values unchanged (P7).
export const STATUS_PERMISSION: Partial<Record<OrderStatus, string>> = {
  CANCELLED: 'orders.cancel',
  SHIPPED: 'orders.ship',
  COMPLETED: 'orders.deliver',
  RETURNED: 'orders.return',
  REFUNDED: 'orders.refund',
};
