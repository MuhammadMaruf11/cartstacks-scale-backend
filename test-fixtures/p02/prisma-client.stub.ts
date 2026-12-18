// PHASE 02 fallback harness ONLY (generated Prisma client not available offline).
export class PrismaClientKnownRequestError extends Error {
  constructor(m: string, public code: string) { super(m); }
}
export const Prisma = { PrismaClientKnownRequestError };
export const Role = { SUPER_ADMIN: 'SUPER_ADMIN', ADMIN: 'ADMIN', STAFF: 'STAFF', CUSTOMER: 'CUSTOMER' } as const;
