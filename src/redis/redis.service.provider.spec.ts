// RedisService against a FAKE ioredis client (no live Redis is contacted): provider URL handling, connection failure,
// and a provider that is connected but REJECTS every command (spent quota).
const clients: any[] = [];
const ctorArgs: any[][] = [];
jest.mock('ioredis', () => {
  const { EventEmitter: EE } = jest.requireActual('events');
  return {
    __esModule: true,
    default: jest.fn().mockImplementation((...args: any[]) => {
      ctorArgs.push(args);
      const c: any = new EE();
      c.status = 'connecting';
      c.ping = jest.fn(async () => 'PONG');
      c.get = jest.fn(async () => null);
      c.set = jest.fn(async () => 'OK');
      c.quit = jest.fn(async () => 'OK');
      c.disconnect = jest.fn();
      clients.push(c);
      return c;
    }),
  };
});

import { RedisService } from './redis.service';

const make = (env: Record<string, string | undefined>) =>
  new RedisService({ get: (k: string) => env[k] } as any);
const flush = () => new Promise((r) => setImmediate(r));

describe('RedisService provider compatibility and failure handling', () => {
  beforeEach(() => {
    clients.length = 0;
    ctorArgs.length = 0;
  });

  it('Render internal redis:// URL is passed to ioredis unchanged (ioredis derives TLS from the scheme)', () => {
    make({ REDIS_URL: 'redis://red-abc123:6379' });
    expect(ctorArgs[0][0]).toBe('redis://red-abc123:6379');
  });

  it('rediss:// URL is passed through unchanged, so TLS stays on', () => {
    make({ REDIS_URL: 'rediss://u:p@host:6379' });
    expect(ctorArgs[0][0]).toBe('rediss://u:p@host:6379');
  });

  it('a quoted REDIS_URL is normalised the same way BullMQ normalises it', () => {
    make({ REDIS_URL: '"redis://red-abc123:6379"' });
    expect(ctorArgs[0][0]).toBe('redis://red-abc123:6379');
  });

  it('a malformed REDIS_URL disables Redis (database-only) instead of throwing during construction', () => {
    const svc = make({ REDIS_URL: 'https://not-redis.example.com' });
    expect(svc.enabled).toBe(false);
    expect(svc.client).toBeNull();
    expect(ctorArgs).toHaveLength(0);
    expect(svc.isAvailable()).toBe(false);
  });

  it('connection failure: error events never throw, the service stays unavailable and every call is an instant fallback', async () => {
    const svc = make({ REDIS_URL: 'redis://red-abc123:6379' });
    svc.onModuleInit();
    const c = clients[0];
    expect(() => c.emit('error', new Error('connect ECONNREFUSED redis://u:topsecret@h:6379'))).not.toThrow();
    c.emit('close');
    expect(svc.isAvailable()).toBe(false);
    expect(await svc.get('k')).toBeNull();
    expect(await svc.tryLock('k', 30)).toBe('unavailable');
    expect(await svc.ping()).toBe(false);
    await expect(svc.guardQueue(async () => 1)).rejects.toThrow(/queue unavailable/);
  });

  it('PROVIDER REJECTS EVERY COMMAND (connected, but PING fails): never becomes available, callers get fallbacks, nothing throws', async () => {
    const svc = make({ REDIS_URL: 'redis://red-abc123:6379' });
    const c = clients[0];
    c.ping.mockRejectedValue(new Error('ERR max requests limit exceeded'));
    c.get.mockRejectedValue(new Error('ERR max requests limit exceeded'));
    c.set.mockRejectedValue(new Error('ERR max requests limit exceeded'));
    c.status = 'ready';
    svc.onModuleInit();
    await flush();
    expect(svc.isAvailable()).toBe(false);
    expect(await svc.get('k')).toBeNull();
    await expect(svc.set('k', 1, 10)).resolves.toBeUndefined();
    expect(await svc.tryLock('k', 30)).toBe('unavailable');
    expect(await svc.getOrSet('k', 60, async () => 'from-db')).toBe('from-db');
    expect(c.get).not.toHaveBeenCalled(); // no I/O at all while the breaker is open
  });
});
