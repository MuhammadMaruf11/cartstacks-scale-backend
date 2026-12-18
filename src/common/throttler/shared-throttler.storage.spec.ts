import { SharedThrottlerStorage, STRICT_MAX } from './shared-throttler.storage';

const make = (impl: () => Promise<unknown>) => {
  const prisma: any = { $queryRaw: jest.fn(impl) };
  return { prisma, storage: new SharedThrottlerStorage(prisma) };
};

describe('SharedThrottlerStorage (database-backed strict limits, no Redis)', () => {
  it('strict limits use the shared database counter and block above the limit', async () => {
    let hits = 0;
    const { storage, prisma } = make(async () => [{ hits: ++hits, ttl_ms: 59000 }]);
    for (let i = 1; i <= 5; i++) expect((await storage.increment('k', 60000, 5, 0, 'default')).isBlocked).toBe(false);
    const sixth = await storage.increment('k', 60000, 5, 0, 'default');
    expect(sixth).toMatchObject({ totalHits: 6, isBlocked: true, timeToBlockExpire: 59000 });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(6);
  });

  it('the count is SHARED: a second instance (same database) continues the first one\'s count', async () => {
    let hits = 0;
    const shared = async () => [{ hits: ++hits, ttl_ms: 1000 }];
    const a = make(shared).storage, b = make(shared).storage;
    for (let i = 0; i < 3; i++) await a.increment('k', 60000, 5, 0, 'default');
    for (let i = 0; i < 2; i++) await b.increment('k', 60000, 5, 0, 'default');
    expect((await b.increment('k', 60000, 5, 0, 'default')).isBlocked).toBe(true);
  });

  it('high-volume limits stay in memory and never touch the database', async () => {
    const { storage, prisma } = make(async () => { throw new Error('should not be called'); });
    const r = await storage.increment('k', 60000, STRICT_MAX + 70, 0, 'default');
    expect(r.totalHits).toBe(1);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('a database failure falls back to an in-memory count: still limited, never an error', async () => {
    const { storage } = make(async () => {
      throw new Error('db down');
    });
    for (let i = 1; i <= 3; i++) {
      expect(
        (await storage.increment('k', 60000, 3, 60000, 'default')).isBlocked,
      ).toBe(false);
    }
    expect(
      (await storage.increment('k', 60000, 3, 60000, 'default')).isBlocked,
    ).toBe(true);
  });
});
