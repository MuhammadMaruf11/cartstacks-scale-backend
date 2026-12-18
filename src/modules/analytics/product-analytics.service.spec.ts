import { ProductAnalyticsService } from './product-analytics.service';
import { buildDedupeKey } from './product-analytics.policy';

// Service behaviour against an in-memory fake of the Prisma client. Real Jest: `npx jest product-analytics`.
// In the offline verification environment it was run with the repo's shim instead (npm run test:product-analytics-service).

function makeFake() {
  const keys = new Set<string>();
  const rows: any[] = [];
  const raw: { text: string; values: unknown[] }[] = [];
  const prisma: any = {
    product: {
      findFirst: async ({ where }: any) => (where.id === 'p1' && where.isActive && where.isPublished ? { id: 'p1' } : null),
      findUnique: async ({ where }: any) => (where.id === 'p1' ? { id: 'p1', name: 'Shirt' } : null),
    },
    productVariation: {
      findFirst: async ({ where }: any) => (where.productId === 'p1' && where.id === 'v1' ? { id: 'v1' } : null),
      findMany: async () => [{ id: 'v1', sku: 'S-1' }, { id: 'v2', sku: 'S-2' }],
    },
    productAnalyticsEvent: {
      createMany: async ({ data, skipDuplicates }: any) => {
        let count = 0;
        for (const d of data) {
          if (keys.has(d.dedupeKey)) { if (!skipDuplicates) throw new Error('unique'); continue; }
          keys.add(d.dedupeKey); rows.push(d); count++;
        }
        return { count };
      },
      groupBy: async ({ by }: any) => {
        const k = by.includes('productVariationId') ? 'productVariationId' : 'productId';
        const m = new Map<string, any>();
        for (const r of rows) {
          const id = `${r.eventType}|${r[k] ?? ''}`;
          const e = m.get(id) ?? { eventType: r.eventType, [k]: r[k] ?? null, _count: { _all: 0 } };
          e._count._all++; m.set(id, e);
        }
        return [...m.values()];
      },
    },
    $queryRaw: async (sql: any) => { raw.push({ text: sql.text, values: sql.values }); return []; },
  };
  return { prisma, rows, raw };
}

const T0 = new Date('2026-12-01T10:00:00.000Z');
const dto = (o: any = {}) => ({ type: 'VIEW', productId: 'p1', sessionId: 'sess-12345678', ...o });

describe('ProductAnalyticsService.track', () => {
  it('records one VIEW with the product id and no customer data', async () => {
    const f = makeFake(); const s = new ProductAnalyticsService(f.prisma);
    const r = await s.track(dto() as any, {}, T0);
    expect(r.recorded).toBe(true);
    expect(f.rows).toHaveLength(1);
    expect(Object.keys(f.rows[0]).sort()).toEqual(['createdAt', 'dedupeKey', 'eventType', 'productId', 'productVariationId', 'sessionId']);
  });

  it('a repeated VIEW inside the window (strict-mode double fire, refresh, retry) is stored once', async () => {
    const f = makeFake(); const s = new ProductAnalyticsService(f.prisma);
    await s.track(dto() as any, {}, T0);
    const again = await s.track(dto() as any, {}, new Date(T0.getTime() + 60_000));
    expect(again.recorded).toBe(false);
    expect(f.rows).toHaveLength(1);
  });

  it('concurrent duplicates insert exactly one row', async () => {
    const f = makeFake(); const s = new ProductAnalyticsService(f.prisma);
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => s.track(dto({ type: 'ADD_TO_CART', productVariationId: 'v1' }) as any, {}, T0)));
    expect(rs.filter((x) => x.recorded)).toHaveLength(1);
    expect(f.rows).toHaveLength(1);
  });

  it('a genuine second ADD_TO_CART after the short window counts again; a different variation or session counts separately', async () => {
    const f = makeFake(); const s = new ProductAnalyticsService(f.prisma);
    await s.track(dto({ type: 'ADD_TO_CART', productVariationId: 'v1' }) as any, {}, T0);
    await s.track(dto({ type: 'ADD_TO_CART', productVariationId: 'v1' }) as any, {}, new Date(T0.getTime() + 10_000));
    await s.track(dto({ type: 'ADD_TO_CART' }) as any, {}, T0);
    await s.track(dto({ type: 'ADD_TO_CART', productVariationId: 'v1', sessionId: 'other-session-1' }) as any, {}, T0);
    expect(f.rows).toHaveLength(4);
  });

  it('VIEW and CLICK are different events (never merged by the dedupe key)', () => {
    const base = { sessionId: 's', productId: 'p1', now: T0 };
    expect(buildDedupeKey({ ...base, type: 'VIEW' })).not.toBe(buildDedupeKey({ ...base, type: 'CLICK' }));
  });

  it('drops a variation that is not this product\'s instead of mis-attributing it', async () => {
    const f = makeFake(); const s = new ProductAnalyticsService(f.prisma);
    const r = await s.track(dto({ productVariationId: 'foreign' }) as any, {}, T0);
    expect(r.recorded).toBe(false);
    expect(f.rows).toHaveLength(0);
  });

  it('drops unknown / inactive / unpublished products and answers success without revealing which', async () => {
    const f = makeFake(); const s = new ProductAnalyticsService(f.prisma);
    const r = await s.track(dto({ productId: 'nope' }) as any, {}, T0);
    expect(r).toEqual({ success: true, recorded: false });
  });

  it('drops crawlers and monitors', async () => {
    const f = makeFake(); const s = new ProductAnalyticsService(f.prisma);
    const r = await s.track(dto() as any, { userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1)' }, T0);
    expect(r.recorded).toBe(false);
    const ok = await s.track(dto() as any, { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1' }, T0);
    expect(ok.recorded).toBe(true);
  });
});

describe('ProductAnalyticsService reads', () => {
  it('summary returns zeros for products with no data, in request order, and rejects bad input', async () => {
    const f = makeFake(); const s = new ProductAnalyticsService(f.prisma);
    const r = await s.summary({ productIds: 'p1,p2,p1' }, T0);
    expect(r.items).toEqual([
      { productId: 'p1', views: 0, clicks: 0, addToCart: 0, incompleteOrders: 0, orders: 0 },
      { productId: 'p2', views: 0, clicks: 0, addToCart: 0, incompleteOrders: 0, orders: 0 },
    ]);
    await expect(s.summary({}, T0)).rejects.toThrow('productIds is required');
    await expect(s.summary({ productIds: 'a b' }, T0)).rejects.toThrow('invalid id');
    await expect(s.summary({ productIds: 'p1', from: 'x' }, T0)).rejects.toThrow('valid ISO');
  });

  it('summary counts events grouped per product and type', async () => {
    const f = makeFake(); const s = new ProductAnalyticsService(f.prisma);
    await s.track(dto() as any, {}, T0);
    await s.track(dto({ type: 'CLICK' }) as any, {}, T0);
    await s.track(dto({ type: 'ADD_TO_CART', productVariationId: 'v1' }) as any, {}, T0);
    const r = await s.summary({ productIds: 'p1' }, new Date(T0.getTime() + 1000));
    expect(r.items[0]).toEqual({ productId: 'p1', views: 1, clicks: 1, addToCart: 1, incompleteOrders: 0, orders: 0 });
  });

  it('the order query is live-orders-only, uses the documented statuses and counts DISTINCT orders', async () => {
    const f = makeFake(); const s = new ProductAnalyticsService(f.prisma);
    await s.summary({ productIds: 'p1' }, T0);
    const q = f.raw.find((x) => x.text.includes('"order_items"'))!;
    expect(q.text).toContain('COUNT(DISTINCT oi."orderId")');
    expect(q.text).toContain('o."deletedAt" IS NULL');
    expect(q.values.some((v) => Array.isArray(v) && (v as string[]).join() === 'PENDING,CONFIRMED,PROCESSING,READY_TO_SHIP,SHIPPED,COMPLETED')).toBe(true);
    expect(q.values.some((v) => Array.isArray(v) && (v as string[]).includes('CANCELLED'))).toBe(false);
  });

  it('the incomplete query excludes completed, superseded and already-ordered attempts and never reads contact fields', async () => {
    const f = makeFake(); const s = new ProductAnalyticsService(f.prisma);
    await s.summary({ productIds: 'p1' }, T0);
    const q = f.raw.find((x) => x.text.includes('"incomplete_checkouts"'))!;
    expect(q.text).toContain(`<> 'COMPLETED'`);
    expect(q.text).toContain('ic."orderId" IS NULL');
    expect(q.text).toContain('o."idempotencyKey" = ic."attemptKey"');
    expect(q.text).toContain('COUNT(DISTINCT ic."id")');
    expect(q.values.some((v) => Array.isArray(v) && (v as string[]).join() === 'superseded,order_placed')).toBe(true);
    expect(/contactEmail|contactPhone|customerId/.test(q.text)).toBe(false);
  });

  it('detail: totals are separate from the variation rows, includes variations with no data, 404 for an unknown product', async () => {
    const f = makeFake(); const s = new ProductAnalyticsService(f.prisma);
    await s.track(dto({ type: 'ADD_TO_CART', productVariationId: 'v1' }) as any, {}, T0);
    const r = await s.detail('p1', {}, new Date(T0.getTime() + 1000));
    expect(r.totals.addToCart).toBe(1);
    expect(r.variations.map((v: any) => v.variationId).sort()).toEqual(['v1', 'v2']);
    expect(r.variations.find((v: any) => v.variationId === 'v1')!.addToCart).toBe(1);
    expect(JSON.stringify(r)).not.toContain('sess-12345678');
    await expect(s.detail('zzz', {}, T0)).rejects.toThrow('Product not found');
  });
});
