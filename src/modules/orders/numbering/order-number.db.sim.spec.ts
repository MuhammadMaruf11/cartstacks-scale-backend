// SIMULATED tests: an in-memory fake of the few SQL statements the allocator issues. They verify the allocator's
// LOGIC (scopes, manual numbers, skipping taken numbers, store resolution). They do NOT verify PostgreSQL row
// locking or the unique indexes - see docs/ORDER_NUMBERING.md for the real-database concurrency procedure.
import { allocateOrderNumber, resolveOrderStoreId } from './order-number.db';

function fakeDb(opts: { stores?: Record<string, string>; productStores?: Array<[string, string]>; orders?: string[] } = {}) {
  const orders = new Set<string>(opts.orders ?? []);
  const seqs = new Map<string, { prefix: string; separator: string; padding: number; nextValue: bigint }>();
  let globalNext = 41n;
  const sql = (s: TemplateStringsArray) => s.join('?').replace(/\s+/g, ' ').trim();
  const tx: any = {
    siteSetting: { findUnique: async () => null },
    store: { findUnique: async ({ where }: any) => (opts.stores?.[where.id] ? { slug: opts.stores[where.id] } : null) },
    productStore: {
      findMany: async ({ where }: any) =>
        (opts.productStores ?? []).filter(([p]) => where.productId.in.includes(p)).map(([productId, storeId]) => ({ productId, storeId })),
    },
    $queryRaw: async (s: TemplateStringsArray, ...v: any[]) => {
      const q = sql(s);
      if (q.includes('lower("orderNumber")')) {
        const hit = [...orders].find((o) => o.toLowerCase() === String(v[0]).toLowerCase());
        return hit ? [{ n: hit }] : [];
      }
      if (q.includes('UPDATE order_number_counters')) return [{ n: globalNext++ }];
      if (q.startsWith('SELECT id FROM order_number_sequences')) return seqs.has(v[0]) ? [{ id: 'x' }] : [];
      if (q.startsWith('SELECT prefix, separator, padding, "nextValue" FROM order_number_sequences')) {
        const r = seqs.get(v[0]);
        return r ? [r] : [];
      }
      if (q.startsWith('UPDATE order_number_sequences SET "nextValue" = "nextValue" + 1')) {
        const r = seqs.get(v[0])!;
        const n = r.nextValue;
        r.nextValue += 1n;
        return [{ ...r, n }];
      }
      throw new Error('unexpected query: ' + q);
    },
    $executeRaw: async (s: TemplateStringsArray, ...v: any[]) => {
      const q = sql(s);
      if (q.startsWith('INSERT INTO order_number_sequences')) {
        const [scope, , prefix] = v;
        if ([...seqs.values()].some((x) => x.prefix === prefix) || seqs.has(scope)) return 0; // ON CONFLICT DO NOTHING
        seqs.set(scope, { prefix, separator: '-', padding: 6, nextValue: 1n });
        return 1;
      }
      if (q.startsWith('UPDATE order_number_sequences SET "nextValue" = GREATEST')) {
        const [min, scope] = v;
        const r = seqs.get(scope)!;
        if (min > r.nextValue) r.nextValue = min;
        return 1;
      }
      throw new Error('unexpected exec: ' + q);
    },
  };
  return { tx, orders, seqs };
}
const take = async (db: ReturnType<typeof fakeDb>, o: any) => {
  const r = await allocateOrderNumber(db.tx, o);
  db.orders.add(r.orderNumber);
  return r;
};

describe('allocateOrderNumber (simulated database)', () => {
  it('gives every shop its own independent sequence', async () => {
    const db = fakeDb({ stores: { A: 'shopa', B: 'shopb' } });
    expect((await take(db, { storeId: 'A' })).orderNumber).toBe('SHOPA-000001');
    expect((await take(db, { storeId: 'B' })).orderNumber).toBe('SHOPB-000001');
    expect((await take(db, { storeId: 'A' })).orderNumber).toBe('SHOPA-000002');
    expect((await take(db, { storeId: 'B' })).orderNumber).toBe('SHOPB-000002');
  });
  it('keeps the legacy global counter and prefix for shop-less orders', async () => {
    const db = fakeDb();
    const r = await take(db, { storeId: null });
    expect(r.orderNumber).toBe('BK000041');
    expect(r.scope).toBe('GLOBAL');
    expect(r.source).toBe('GENERATED');
  });
  it('hands out unique numbers for many simultaneous allocations of one shop (logic only)', async () => {
    const db = fakeDb({ stores: { A: 'shopa' } });
    const all = await Promise.all(Array.from({ length: 50 }, () => take(db, { storeId: 'A' })));
    expect(new Set(all.map((r) => r.orderNumber)).size).toBe(50);
  });
  it('preserves a manual external number exactly and marks it EXTERNAL', async () => {
    const db = fakeDb({ stores: { A: 'shopa' } });
    const r = await take(db, { storeId: 'A', manual: ' FB-2024/0099 ' });
    expect(r.orderNumber).toBe('FB-2024/0099');
    expect(r.source).toBe('EXTERNAL');
    expect(r.externalOrderNumber).toBe('FB-2024/0099');
  });
  it('rejects a case-insensitive duplicate of an existing number', async () => {
    const db = fakeDb({ stores: { A: 'shopa' }, orders: ['FB-1'] });
    let msg = '';
    try { await allocateOrderNumber(db.tx, { storeId: 'A', manual: 'fb-1' }); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('already used');
    expect(msg).toContain('"FB-1"');
  });
  it('rejects blank / invalid manual numbers', async () => {
    const db = fakeDb({ stores: { A: 'shopa' } });
    for (const bad of ['   ', 'a b', '<x>', 'x'.repeat(65)]) {
      let failed = false;
      try { await allocateOrderNumber(db.tx, { storeId: 'A', manual: bad }); } catch { failed = true; }
      // whitespace-only counts as "no manual value" in the allocator and is rejected earlier by the admin DTO flow
      if (bad.trim() !== '') expect(failed).toBe(true);
    }
  });
  it('moves the shop counter past a manual number of its own shape, so it is never generated again', async () => {
    const db = fakeDb({ stores: { A: 'shopa' } });
    await take(db, { storeId: 'A', manual: 'SHOPA-000010' });
    expect((await take(db, { storeId: 'A' })).orderNumber).toBe('SHOPA-000011');
  });
  it('skips a generated number that a manual/external order already took', async () => {
    const db = fakeDb({ stores: { A: 'shopa' }, orders: ['shopa-000001'] });
    expect((await take(db, { storeId: 'A' })).orderNumber).toBe('SHOPA-000002');
  });
  it('gives a second shop with the same slug letters a different prefix', async () => {
    const db = fakeDb({ stores: { A: 'moto-gear', B: 'moto gear' } });
    expect((await take(db, { storeId: 'A' })).orderNumber).toBe('MOTOGEAR-000001');
    expect((await take(db, { storeId: 'B' })).orderNumber).toBe('MOTOGEAR2-000001');
  });
});

describe('resolveOrderStoreId', () => {
  const links: Array<[string, string]> = [['p1', 'A'], ['p2', 'A'], ['p3', 'B'], ['p1', 'C'], ['p2', 'C']];
  it('uses the single shop that carries every product', async () => {
    const db = fakeDb({ productStores: links });
    expect(await resolveOrderStoreId(db.tx, ['p3'])).toBe('B');
  });
  it('falls back to the global sequence for a mixed-shop cart (no guessing)', async () => {
    const db = fakeDb({ productStores: links });
    expect(await resolveOrderStoreId(db.tx, ['p1', 'p3'])).toBeNull();
  });
  it('falls back to global when several shops carry everything and none was chosen', async () => {
    const db = fakeDb({ productStores: links });
    expect(await resolveOrderStoreId(db.tx, ['p1', 'p2'])).toBeNull();
  });
  it('honours an explicit shop that fits, and errors for admins when it does not', async () => {
    const db = fakeDb({ productStores: links });
    expect(await resolveOrderStoreId(db.tx, ['p1', 'p2'], 'C')).toBe('C');
    let failed = false;
    try { await resolveOrderStoreId(db.tx, ['p3'], 'A', true); } catch { failed = true; }
    expect(failed).toBe(true);
    expect(await resolveOrderStoreId(db.tx, ['p3'], 'A', false)).toBe('B'); // storefront hint ignored
  });
});
