/* eslint-disable @typescript-eslint/no-explicit-any */
// Tiny in-memory stand-in for the Prisma calls the abandoned-cart code makes, used ONLY by unit specs. It evaluates the
// same `where` shapes (equality, null, gt/gte/lt/lte/not/in/notIn, AND/OR, nested relation objects) so the specs can
// exercise the conditional compare-and-swap writes. It is NOT Prisma: it proves the code's logic, not Prisma's SQL.
export function matches(row: any, where: any): boolean {
  if (!where) return true;
  for (const [k, cond] of Object.entries(where)) {
    if (k === 'AND') { if (!(cond as any[]).every((c) => matches(row, c))) return false; continue; }
    if (k === 'OR') { if (!(cond as any[]).some((c) => matches(row, c))) return false; continue; }
    if (k === 'NOT') { if (matches(row, cond)) return false; continue; }
    const v = row?.[k];
    if (cond === null) { if (v !== null && v !== undefined) return false; continue; }
    if (cond instanceof Date) { if (!(v instanceof Date) || v.getTime() !== cond.getTime()) return false; continue; }
    if (typeof cond === 'object') {
      const c: any = cond;
      const num = (x: any) => (x instanceof Date ? x.getTime() : x);
      if ('none' in c) { if (Array.isArray(v) && v.some((x: any) => matches(x, c.none))) return false; continue; }
      if ('some' in c) { if (!Array.isArray(v) || !v.some((x: any) => matches(x, c.some))) return false; continue; }
      const ops = ['gt', 'gte', 'lt', 'lte', 'not', 'in', 'notIn', 'equals'];
      if (Object.keys(c).some((o) => ops.includes(o))) {
        if ('equals' in c && num(v) !== num(c.equals)) return false;
        if ('gt' in c && !(v != null && num(v) > num(c.gt))) return false;
        if ('gte' in c && !(v != null && num(v) >= num(c.gte))) return false;
        if ('lt' in c && !(v != null && num(v) < num(c.lt))) return false;
        if ('lte' in c && !(v != null && num(v) <= num(c.lte))) return false;
        if ('not' in c) {
          const n = c.not;
          if (n === null) { if (v == null) return false; }
          else if (typeof n === 'object' && !(n instanceof Date)) { if (matches({ v }, { v: n })) return false; }
          else if (num(v) === num(n)) return false;
        }
        if ('in' in c && !c.in.includes(v)) return false;
        if ('notIn' in c && c.notIn.includes(v)) return false;
        continue;
      }
      if (v === undefined || v === null || typeof v !== 'object' || !matches(v, c)) return false; // relation filter
      continue;
    }
    if (v !== cond) return false;
  }
  return true;
}

/** Applies a Prisma `data` object ({ increment } supported) to a row. */
export function applyData(row: any, data: any) {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && !(v instanceof Date) && 'increment' in (v as any)) row[k] = (row[k] ?? 0) + (v as any).increment;
    else row[k] = v;
  }
}

/** A table of plain row objects with the Prisma delegate methods the code under test uses. */
export function table(rows: any[], opts: { failWrites?: () => boolean } = {}) {
  return {
    rows,
    findUnique: async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null,
    findMany: async ({ where, take }: any = {}) => rows.filter((r) => matches(r, where)).slice(0, take ?? rows.length),
    count: async ({ where }: any = {}) => rows.filter((r) => matches(r, where)).length,
    updateMany: async ({ where, data }: any) => {
      if (opts.failWrites?.()) throw new Error('database unavailable');
      // evaluate then apply per row, like a single UPDATE ... WHERE under row locks
      let n = 0;
      for (const r of rows) if (matches(r, where)) { applyData(r, data); n++; }
      return { count: n };
    },
  };
}
