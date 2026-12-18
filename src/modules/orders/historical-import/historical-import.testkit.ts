/* eslint-disable @typescript-eslint/no-explicit-any */
// Shared in-memory database for the historical import service specs (08A spec + 08C recovery spec). Test support only.
import { HistoricalOrderImportService } from './historical-import.service';

const ci = (a: any, b: any) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();

export function makeEnv(seed: { variations?: any[]; products?: any[]; users?: any[]; orders?: any[] } = {}) {
  const st: any = {
    batches: [] as any[], rows: [] as any[], orders: [...(seed.orders ?? [])], products: [...(seed.products ?? [])], events: [] as any[],
    audits: [] as any[], placeholderCreates: 0, seq: 0,
  };
  const matchRow = (r: any, where: any) =>
    (where.id === undefined || r.id === where.id) &&
    (where.batchId === undefined || r.batchId === where.batchId) &&
    (where.status === undefined || (where.status.in ? where.status.in.includes(r.status) : where.status.not ? r.status !== where.status.not : r.status === where.status)) &&
    (where.rowNumber === undefined || r.rowNumber > where.rowNumber.gt) &&
    (where.id?.notIn === undefined || !where.id.notIn.includes(r.id)) &&
    (where.payloadScrubbedAt === undefined || r.payloadScrubbedAt != null);
  const prisma: any = {
    orderImportBatch: {
      create: async ({ data }: any) => { const b = { id: `b${++st.seq}`, lockedAt: null, importedRows: 0, failedRows: 0, createdAt: new Date(), updatedAt: new Date(), completedAt: null, confirmedAt: null, ...data }; st.batches.push(b); return b; },
      findFirst: async ({ where }: any) => st.batches.find((b: any) => (!where.id || b.id === where.id) && (!where.adapter || b.adapter === where.adapter) && (!where.fileHash || b.fileHash === where.fileHash) && (!where.status?.not || b.status !== where.status.not)) ?? null,
      findUnique: async ({ where }: any) => st.batches.find((b: any) => b.id === where.id) ?? null,
      findUniqueOrThrow: async ({ where }: any) => st.batches.find((b: any) => b.id === where.id),
      findMany: async () => st.batches, count: async () => st.batches.length,
      updateMany: async ({ where, data }: any) => {
        const hits = st.batches.filter((b: any) => {
          if (where.id && b.id !== where.id) return false;
          if (where.adapter && b.adapter !== where.adapter) return false;
          if (where.status && b.status !== where.status) return false;
          if (where.validRows?.gt !== undefined && !(b.validRows > where.validRows.gt)) return false;
          if (where.lockedAt !== undefined && (b.lockedAt?.getTime?.() ?? null) !== (where.lockedAt?.getTime?.() ?? null)) return false;
          if (where.OR) {
            const okLock = where.OR.some((l: any) => (l.lockedAt === null ? b.lockedAt === null : !!b.lockedAt && b.lockedAt < l.lockedAt.lt));
            if (!okLock) return false;
          }
          if (where.AND) {
            const [gate, lock] = where.AND;
            const okStatus = gate.OR.some((g: any) => g.status === b.status);
            const okLock = lock.OR.some((l: any) => (l.lockedAt === null ? b.lockedAt === null : b.lockedAt && b.lockedAt < l.lockedAt.lt));
            if (!okStatus || !okLock) return false;
          }
          return true;
        });
        hits.forEach((b: any) => Object.assign(b, data));
        return { count: hits.length };
      },
    },
    orderImportRow: {
      createMany: async ({ data }: any) => { data.forEach((d: any) => st.rows.push({ id: `r${++st.seq}`, attempts: 0, processedAt: null, orderId: null, payloadScrubbedAt: null, ...d })); return { count: data.length }; },
      findMany: async ({ where, orderBy, skip = 0, take = 1e9 }: any) => {
        let rows = st.rows.filter((r: any) => matchRow(r, where));
        const ord = Array.isArray(orderBy) ? orderBy : [orderBy];
        rows = rows.sort((a: any, b: any) => { for (const o of ord) { const k = Object.keys(o)[0]; const d = o[k] === 'asc' ? 1 : -1; if (a[k] !== b[k]) return (a[k] - b[k]) * d; } return 0; });
        return rows.slice(skip, skip + take);
      },
      findFirst: async ({ where }: any) => st.rows.find((r: any) => matchRow(r, where)) ?? null,
      count: async ({ where }: any) => st.rows.filter((r: any) => matchRow(r, where)).length,
      updateMany: async ({ where, data }: any) => {
        const hits = st.rows.filter((r: any) => matchRow(r, where));
        hits.forEach((r: any) => { const d = { ...data }; if (d.attempts?.increment) { r.attempts += d.attempts.increment; delete d.attempts; } Object.assign(r, d); });
        return { count: hits.length };
      },
      update: async ({ where, data }: any) => { const r = st.rows.find((x: any) => x.id === where.id); Object.assign(r, data); return r; },
      groupBy: async ({ where }: any) => { const m = new Map<string, number>(); st.rows.filter((r: any) => r.batchId === where.batchId).forEach((r: any) => m.set(r.status, (m.get(r.status) ?? 0) + 1)); return [...m].map(([status, n]) => ({ status, _count: { _all: n } })); },
    },
    order: {
      findMany: async ({ where, select }: any) => {
        if (where.id?.in) return st.orders.filter((o: any) => where.id.in.includes(o.id)).map((o: any) => ({ id: o.id, orderNumber: o.orderNumber }));
        return st.orders.filter((o: any) => where.OR.some((c: any) => (c.externalOrderId ? o.importSource === c.importSource && c.externalOrderId.in.includes(o.externalOrderId) : c.orderNumber.in.some((n: string) => ci(n, o.orderNumber)))));
      },
      findFirst: async ({ where }: any) => st.orders.find((o: any) => where.OR.some((c: any) => (c.externalOrderId !== undefined ? o.importSource === c.importSource && o.externalOrderId === c.externalOrderId : ci(o.orderNumber, c.orderNumber.equals)))) ?? null,
      create: async ({ data }: any) => { const rec = { id: `o${++st.seq}`, ...data }; st.orders.push(rec); return { id: rec.id }; },
    },
    productVariation: { findMany: async ({ where }: any) => (seed.variations ?? []).filter((v: any) => where.OR.some((c: any) => ci(v.sku, c.sku.equals))) },
    product: {
      findMany: async ({ where }: any) => st.products.filter((p: any) => p.sku && where.OR.some((c: any) => ci(p.sku, c.sku.equals))),
      upsert: async ({ where, create }: any) => { let p = st.products.find((x: any) => x.slug === where.slug); if (!p) { p = { id: `p${++st.seq}`, ...create }; st.products.push(p); st.placeholderCreates++; } return { id: p.id }; },
    },
    user: { findMany: async ({ where, take }: any) => (seed.users ?? []).filter((u: any) => (where.OR ? where.OR.some((c: any) => ci(u.email, c.email.equals)) : ci(u.email, where.email.equals)) && u.role === where.role && u.isActive === where.isActive).slice(0, take) },
    orderEvent: { create: async ({ data }: any) => { st.events.push(data); return { id: `e${++st.seq}` }; } },
    $transaction: async (fn: any) => fn(prisma),
  };
  const perms: any = { userHasPermission: jest.fn(async (id: string) => id === 'admin') };
  const audit: any = { record: jest.fn(async (e: any) => { st.audits.push(e); }) };
  const svc = new HistoricalOrderImportService(prisma, perms, audit);
  return { svc, st, prisma, perms };
}

export const file = (obj: any, name = 'legacy.json') => ({ originalname: name, size: 0, buffer: Buffer.from(JSON.stringify(obj)) });
export const OPTS = JSON.stringify({ sourceKey: 'oldshop', utcOffset: '+06:00' });

