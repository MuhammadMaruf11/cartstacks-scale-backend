// Offline stub (00E4 tests only): Prisma.sql builds {strings, values} exactly like the real Prisma.Sql the service/specs read.
export const Prisma: any = {
  sql: (strings: TemplateStringsArray, ...values: any[]) => ({ strings: [...strings], values }),
  PrismaClientKnownRequestError: class extends Error { code: string; constructor(m: string, o: any) { super(m); this.code = o?.code; } },
};
export const Role = { SUPER_ADMIN: 'SUPER_ADMIN', ADMIN: 'ADMIN', STAFF: 'STAFF', CUSTOMER: 'CUSTOMER' } as const;
