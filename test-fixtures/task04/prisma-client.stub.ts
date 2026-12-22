// Offline harness ONLY (generated Prisma client unavailable). Values mirror prisma/schema.prisma enums used by UsersService.
export const Role = { SUPER_ADMIN: 'SUPER_ADMIN', ADMIN: 'ADMIN', STAFF: 'STAFF', CUSTOMER: 'CUSTOMER' } as const;
export const Prisma: any = {};
// Added for the direct-write redaction spec (payment-ledger.tx.ts imports these enums).
export const OrderStatus = new Proxy({}, { get: (_t, k) => String(k) }) as Record<string, string>;
export const PaymentStatus = new Proxy({}, { get: (_t, k) => String(k) }) as Record<string, string>;
// Added for the queue specs: Prisma.sql as a tagged template that keeps {strings, values} like the real one.
(Prisma as any).sql = (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings: [...strings], values });

// Added for the settings specs: error class the homepage-layout writer checks with instanceof.
(Prisma as any).PrismaClientKnownRequestError = class PrismaClientKnownRequestError extends Error { code: string; constructor(m: string, o: { code: string }) { super(m); this.code = o?.code; } };
