// Startup-race regression test with a fake ioredis client (NO live Redis is contacted).

const clients: any[] = [];
jest.mock('ioredis', () => {
  const { EventEmitter: EE } = jest.requireActual('events');
  return {
    __esModule: true,
    default: jest.fn().mockImplementation(() => {
      const c: any = new EE();
      c.status = 'connecting';
      c.ping = jest.fn(async () => 'PONG');
      c.quit = jest.fn(async () => 'OK');
      c.disconnect = jest.fn();
      clients.push(c);
      return c;
    }),
  };
});

import { RedisService } from './redis.service';

const make = () =>
  new RedisService({
    get: (k: string) => (k === 'REDIS_URL' ? 'redis://fake:6379' : undefined),
  } as any);
const flush = () => new Promise((r) => setImmediate(r));

describe('RedisService startup race', () => {
  beforeEach(() => {
    clients.length = 0;
  });

  it('client already `ready` before onModuleInit (event missed): becomes available', async () => {
    const svc = make();
    const c = clients[0];
    c.status = 'ready'; // the 'ready' event fired before any listener existed
    expect(svc.isAvailable()).toBe(false);
    svc.onModuleInit();
    await flush();
    expect(c.ping).toHaveBeenCalledTimes(1);
    expect(svc.isAvailable()).toBe(true);
  });

  it('client becomes ready AFTER onModuleInit: the listener handles it once, no extra probe from the status check', async () => {
    const svc = make();
    const c = clients[0];
    svc.onModuleInit(); // status 'connecting': the status check must not fire
    await flush();
    expect(c.ping).not.toHaveBeenCalled();
    c.status = 'ready';
    c.emit('ready');
    await flush();
    expect(c.ping).toHaveBeenCalledTimes(1);
    expect(svc.isAvailable()).toBe(true);
  });

  it('registers each listener exactly once (no duplicate event handling)', () => {
    const svc = make();
    const c = clients[0];
    c.status = 'ready';
    svc.onModuleInit();
    for (const ev of ['ready', 'close', 'end', 'reconnecting', 'error'])
      expect(c.listenerCount(ev)).toBe(1);
  });

  it('a later reconnect still recovers through the listener', async () => {
    const svc = make();
    const c = clients[0];
    c.status = 'ready';
    svc.onModuleInit();
    await flush();
    c.emit('close');
    expect(svc.isAvailable()).toBe(false);
    c.emit('ready');
    await flush();
    expect(c.ping).toHaveBeenCalledTimes(2); // 1 startup + 1 reconnect
  });
});

