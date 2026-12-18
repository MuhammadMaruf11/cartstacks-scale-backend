// 14A fallback harness ONLY (the generated Prisma client is not available offline). Prisma.sql is mimicked just enough
// to let the spec read the SQL text and the bound values of the raw aggregations.
export const Role = { SUPER_ADMIN: 'SUPER_ADMIN', ADMIN: 'ADMIN', STAFF: 'STAFF', CUSTOMER: 'CUSTOMER' } as const;
export class Sql {
  constructor(public strings: readonly string[], public values: unknown[]) {}
  get text(): string {
    return this.strings.reduce((acc, s, i) => acc + s + (i < this.values.length ? (this.values[i] instanceof Sql ? (this.values[i] as Sql).text : `$${i + 1}`) : ''), '');
  }
}
export namespace Prisma {
  export type Sql = import('./prisma-client.stub').Sql;
}
export const Prisma = {
  sql: (strings: readonly string[], ...values: unknown[]) => new Sql(strings, values),
};
