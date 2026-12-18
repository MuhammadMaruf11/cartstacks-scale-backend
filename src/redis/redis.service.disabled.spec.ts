import { RedisService } from './redis.service';

const make = (env: Record<string, string | undefined>) => {
  const config: any = { get: (k: string) => env[k] };
  return new RedisService(config);
};

describe('RedisService with Redis OFF (not configured / disabled)', () => {
  for (const [label, env] of [
    ['REDIS_URL unset', {}],
    ['REDIS_URL empty', { REDIS_URL: '' }],
    ['REDIS_ENABLED=false', { REDIS_URL: 'redis://nowhere:6379', REDIS_ENABLED: 'false' }],
  ] as const) {
    it(`${label}: no client is created, every call is an instant, harmless fallback`, async () => {
      const r = make(env as any);
      r.onModuleInit();
      expect(r.enabled).toBe(false);
      expect(r.client).toBeNull();
      expect(r.isAvailable()).toBe(false);
      expect(r.status()).toEqual({ status: 'disabled', available: false });
      expect(await r.get('k')).toBeNull();
      await expect(r.set('k', { a: 1 }, 10)).resolves.toBeUndefined();
      await expect(r.del('k')).resolves.toBeUndefined();
      await expect(r.delMany(['a', 'b'])).resolves.toBeUndefined();
      await expect(r.delByPattern('product:*')).resolves.toBeUndefined();
      expect(await r.tryLock('lock', 30)).toBe('unavailable');
      expect(await r.ping()).toBe(false);
      await r.onModuleDestroy();
    });
  }

  it('getOrSet always serves the authoritative loader (single-flight, short in-process copy) when Redis is off', async () => {
    const r = make({});
    let calls = 0;
    const loader = async () => ({ n: ++calls });
    const [a, b] = await Promise.all([r.getOrSet('k', 60, loader), r.getOrSet('k', 60, loader)]);
    expect(a).toEqual({ n: 1 });
    expect(b).toEqual({ n: 1 }); // concurrent callers share one database load
    await r.del('k'); // an invalidation drops the micro cache: the next read hits the database again
    expect(await r.getOrSet('k', 60, loader)).toEqual({ n: 2 });
  });

  it('a loader error is propagated (the database is authoritative) and not cached', async () => {
    const r = make({});
    await expect(r.getOrSet('k', 60, async () => { throw new Error('db down'); })).rejects.toThrow('db down');
    expect(await r.getOrSet('k', 60, async () => 'fresh')).toBe('fresh');
  });
});
