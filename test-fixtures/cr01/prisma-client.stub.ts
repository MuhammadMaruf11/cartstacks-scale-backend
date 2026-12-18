// CR01 fallback harness ONLY (the generated Prisma client is not available offline). Mirrors the enums in schema.prisma.
export const QuestionStatus = { PENDING: 'PENDING', APPROVED: 'APPROVED', HIDDEN: 'HIDDEN' } as const;
export const QuestionSource = { ADMIN_FAQ: 'ADMIN_FAQ', CUSTOMER: 'CUSTOMER' } as const;
export const Role = { SUPER_ADMIN: 'SUPER_ADMIN', ADMIN: 'ADMIN', STAFF: 'STAFF', CUSTOMER: 'CUSTOMER' } as const;
export namespace Prisma { export type QuestionWhereInput = Record<string, unknown>; }
