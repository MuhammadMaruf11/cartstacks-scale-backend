/* eslint-disable @typescript-eslint/no-explicit-any */
// TEST-ONLY in-memory e-mail outbox table for the Phase 10A / 10B specs. It enforces the SAME rule the migration
// 20270103010000_recovery_email_single_slot creates (at most one PENDING / SENDING / FAILED+outcomeUnknown row per parent),
// so the services' compare-and-swap writes and unique-violation handling run against it. It is NOT Prisma / PostgreSQL:
// it proves the code's logic, not the database's behaviour (the real index still has to be verified on a database).
import { applyData, matches } from '../../modules/abandoned-carts/abandoned-cart.testkit';

export const isBlockingRow = (e: any) =>
  e.status === 'PENDING' || e.status === 'SENDING' || (e.status === 'FAILED' && e.outcomeUnknown === true);

export const p2002 = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

/**
 * @param rows       the email rows (mutated in place)
 * @param parentKey  'recoveryId' (10A) | 'checkoutId' (10B)
 * @param relation   name of the parent relation on each row ('recovery' | 'checkout'); each parent object exposes a live
 *                   `emails` array of its rows, so nested relation filters (`recovery: { emails: { none: ... } }`) work
 * @param parents    parent objects by id, e.g. { r1: { status: 'ABANDONED' } }
 */
export function slotTable(rows: any[], parentKey: string, relation: string, parents: Record<string, any>) {
  for (const [id, p] of Object.entries(parents)) {
    p.id = id;
    Object.defineProperty(p, 'emails', { get: () => rows.filter((r) => r[parentKey] === id), configurable: true });
  }
  const link = () => rows.forEach((r) => (r[relation] = parents[r[parentKey]]));
  link();
  const violates = (parentId: string) => rows.filter((r) => r[parentKey] === parentId && isBlockingRow(r)).length > 1;
  return {
    rows,
    findUnique: async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null,
    findFirst: async ({ where }: any = {}) => rows.find((r) => matches(r, where)) ?? null,
    findMany: async ({ where }: any = {}) => rows.filter((r) => matches(r, where)),
    updateMany: async ({ where, data }: any) => {
      const targets = rows.filter((r) => matches(r, where));
      const backup = targets.map((r) => ({ ...r }));
      targets.forEach((r) => applyData(r, data));
      if (targets.some((r) => violates(r[parentKey]))) {
        targets.forEach((r, i) => Object.assign(r, backup[i])); // the statement fails as a whole
        throw p2002();
      }
      return { count: targets.length };
    },
    createMany: async ({ data, skipDuplicates }: any) => {
      let n = 0;
      for (const d of data) {
        const dupSeq = rows.some((x) => x[parentKey] === d[parentKey] && x.sequence === d.sequence);
        const row = { id: `new-${rows.length + 1}`, outcomeUnknown: false, redeemedAt: null, ...d };
        rows.push(row);
        const bad = dupSeq || violates(row[parentKey]);
        if (bad) {
          rows.pop();
          if (skipDuplicates) continue; // INSERT ... ON CONFLICT DO NOTHING: any unique index, incl. the partial one
          throw p2002();
        }
        n++;
      }
      link();
      return { count: n };
    },
  };
}
