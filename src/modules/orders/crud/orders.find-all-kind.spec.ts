import { OrdersService } from '../orders.service';

// PHASE 11EB - the additive `kind` filter of OrdersService.findAll, against the REAL service and a recording fake.
function svc() {
  const calls: any[] = [];
  const prisma: any = {
    order: {
      findMany: async (a: any) => (calls.push(a), []),
      count: async () => 0,
    },
  };
  const s = new OrdersService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  return { s, calls };
}

describe('OrdersService.findAll kind filter', () => {
  it('without kind the where clause is exactly what it was (no AND added)', async () => {
    const { s, calls } = svc();
    await s.findAll({ search: 'rahim', status: 'PENDING' as any });
    expect(calls[0].where.AND).toBeUndefined();
    expect(calls[0].where.deletedAt).toBeNull();
    expect(calls[0].where.OR).toHaveLength(6);
  });

  it('THIRD_PARTY adds the third-party predicate in AND, next to the search OR (they cannot overwrite each other)', async () => {
    const { s, calls } = svc();
    await s.findAll({ search: 'x', kind: 'THIRD_PARTY' });
    expect(calls[0].where.OR).toHaveLength(6);
    expect(calls[0].where.AND).toEqual([{ OR: [{ importSource: { not: null } }, { creationChannel: { in: ['CSV_IMPORT', 'THIRD_PARTY'] } }] }]);
  });

  it('WEBSITE keeps NULL-channel legacy orders', async () => {
    const { s, calls } = svc();
    await s.findAll({ kind: 'WEBSITE' });
    expect(calls[0].where.AND).toEqual([{ importSource: null, OR: [{ creationChannel: null }, { creationChannel: { notIn: ['CSV_IMPORT', 'THIRD_PARTY'] } }] }]);
  });

  it('live orders only: the kind filter never exposes soft-deleted orders', async () => {
    const { s, calls } = svc();
    await s.findAll({ kind: 'WEBSITE' });
    expect(calls[0].where.deletedAt).toBeNull();
  });

  it('sourceName is an exact, case-insensitive filter on the source; it neither widens nor replaces the search OR', async () => {
    const { s, calls } = svc();
    await s.findAll({ kind: 'THIRD_PARTY', sourceName: '  Daraz BD ', search: 'rahim' });
    expect(calls[0].where.sourceName).toEqual({ equals: 'Daraz BD', mode: 'insensitive' });
    expect(calls[0].where.OR).toHaveLength(6); // search untouched: it still matches names/phones/ids/SKUs across all sources
    expect(calls[0].where.AND).toHaveLength(1);
  });

  it('a blank sourceName adds no filter', async () => {
    const { s, calls } = svc();
    await s.findAll({ kind: 'THIRD_PARTY', sourceName: '   ' });
    expect(calls[0].where.sourceName).toBeUndefined();
  });
});
