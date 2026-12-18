// PHASE 08C offline harness ONLY (the generated Prisma client is not available offline). Values mirror prisma/schema.prisma.
export const OrderImportBatchStatus = { PREVIEWED: 'PREVIEWED', PROCESSING: 'PROCESSING', COMPLETED: 'COMPLETED', COMPLETED_WITH_ERRORS: 'COMPLETED_WITH_ERRORS', CANCELLED: 'CANCELLED' } as const;
export const OrderImportRowStatus = { VALID: 'VALID', INVALID: 'INVALID', DUPLICATE: 'DUPLICATE', IMPORTED: 'IMPORTED', FAILED: 'FAILED' } as const;
export const Prisma = { DbNull: Symbol('DbNull') } as const;
export const OrderCreationChannel = new Proxy({}, { get: (_t, k) => String(k) }) as Record<string, string>;
export const OrderStatus = { PENDING: 'PENDING', CONFIRMED: 'CONFIRMED', PROCESSING: 'PROCESSING', READY_TO_SHIP: 'READY_TO_SHIP', SHIPPED: 'SHIPPED', COMPLETED: 'COMPLETED', CANCELLED: 'CANCELLED', RETURNED: 'RETURNED', REFUNDED: 'REFUNDED', FAILED_DELIVERY: 'FAILED_DELIVERY' } as const;
export const PaymentStatus = new Proxy({}, { get: (_t, k) => String(k) }) as Record<string, string>;
export const Role = { SUPER_ADMIN: 'SUPER_ADMIN', ADMIN: 'ADMIN', STAFF: 'STAFF' } as const;
export type Order = any; // eslint-disable-line @typescript-eslint/no-explicit-any
