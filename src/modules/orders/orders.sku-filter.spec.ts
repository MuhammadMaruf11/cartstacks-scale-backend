import { OrdersService } from './orders.service';

// PHASE 11EK - SKU filter of GET /orders: ProductVariation.sku through the order items, with pagination and combined filters.
function svc(total = 0) {
  const calls: any[] = [];
  const counts: any[] = [];
  const prisma: any = {
    order: {
      findMany: async (a: any) => (calls.push(a), []),
      count: async (a: any) => (counts.push(a), total),
    },
  };
  const s = new OrdersService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  return { s, calls, counts };
}

const skuClause = (text: string) => ({
  items: {
    some: {
      OR: [
        { productVariation: { is: { sku: { contains: text, mode: 'insensitive' } } } },
        { skuSnapshot: { contains: text, mode: 'insensitive' } },
      ],
    },
  },
});

describe('OrdersService.findAll SKU filter (11EK)', () => {
  it('sku adds an items-some clause on ProductVariation.sku (case-insensitive contains), trimmed', async () => {
    const { s, calls } = svc();
    await s.findAll({ sku: '  tee-red-m ' });
    expect(calls[0].where.AND).toEqual([skuClause('tee-red-m')]);
  });

  it('a blank sku adds no filter', async () => {
    const { s, calls } = svc();
    await s.findAll({ sku: '   ' });
    expect(calls[0].where.AND).toBeUndefined();
  });

  it('uses a relation filter (no join), so findMany and count get the SAME where and an order with several matching items is one row', async () => {
    const { s, calls, counts } = svc(41);
    await s.findAll({ sku: 'TEE', page: 3, limit: 10 });
    expect(counts[0].where).toBe(calls[0].where);
    expect(calls[0].skip).toBe(20);
    expect(calls[0].take).toBe(10);
    expect(calls[0].orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]); // stable pagination tiebreaker kept
    expect(JSON.stringify(calls[0].where)).not.toContain('"include"');
  });

  it('combines with status, payment status, dates, payment method, platform and kind (all AND-ed, none dropped)', async () => {
    const { s, calls } = svc();
    await s.findAll({
      sku: 'TEE',
      status: 'PENDING' as any,
      paymentStatus: 'UNPAID' as any,
      dateFrom: '2026-01-01',
      dateTo: '2026-01-31',
      paymentMethod: 'cod',
      platform: 'Bikubuy',
      kind: 'WEBSITE',
    });
    const w = calls[0].where;
    expect(w.status).toBe('PENDING');
    expect(w.paymentStatus).toBe('UNPAID');
    expect(w.createdAt.gte).toBeInstanceOf(Date);
    expect(w.createdAt.lte).toBeInstanceOf(Date);
    expect(w.payments.some.gateway.equals).toBe('cod');
    expect(w.AND).toHaveLength(3); // kind + platform + sku
    expect(w.AND).toContainEqual(skuClause('TEE'));
    expect(w.deletedAt).toBeNull();
    expect(w.offloadedAt).toBeNull();
  });

  it('combines with free-text search: search OR stays separate, sku stays in AND', async () => {
    const { s, calls } = svc();
    await s.findAll({ sku: 'TEE', search: 'rahim' });
    expect(calls[0].where.AND).toEqual([skuClause('TEE')]);
    expect(calls[0].where.OR).toHaveLength(6);
  });

  it('free-text search also finds an order by item SKU', async () => {
    const { s, calls } = svc();
    await s.findAll({ search: 'SKU-77' });
    expect(calls[0].where.OR).toContainEqual(skuClause('SKU-77'));
  });

  it('never exposes soft-deleted or offloaded orders through the SKU filter', async () => {
    const { s, calls } = svc();
    await s.findAll({ sku: 'TEE' });
    expect(calls[0].where.deletedAt).toBeNull();
    expect(calls[0].where.offloadedAt).toBeNull();
  });
});
