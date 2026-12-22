import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { raceTimeout } from '../common/utils/race-timeout';
import { sanitizeJobError } from '../jobs/job-errors';
import {
  describeRedisUrl,
  isUsableRedisUrl,
  normalizeRedisUrl,
} from '../queue/redis-connection';

// Prefixes flushed ONLY when too many invalidations were missed during an outage to replay
// them one by one (see MAX_PENDING).
const CACHE_PREFIXES = [
  'product:*',
  'categories:*',
  'setting:*',
  'rbac:*',
  'ranked:*',
  'qa:*',
];

const num = (v: string | undefined, d: number) =>
  v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d;

const OP_TIMEOUT_MS = num(process.env.REDIS_OP_TIMEOUT_MS, 40); // healthy op ~1 ms; slower = bypass
const HEDGE_MS = num(process.env.REDIS_HEDGE_MS, 10); // getOrSet starts the database load if Redis is silent this long
const HEARTBEAT_MS = num(process.env.REDIS_HEARTBEAT_MS, 1000);
const PROBE_TIMEOUT_MS = 150;
const STABLE_BEATS = 3; // consecutive good heartbeats before re-enabling (more after recent flapping)
const MAX_PENDING = 2000;
const LOCAL_TTL_MS = 3000; // outage-only micro cache (public data read through getOrSet)
const LOCAL_MAX = 500;
const LOG_EVERY_MS = 30000;

class TrippedError extends Error {
  constructor() {
    super('redis breaker tripped');
  }
}

/**
 * Redis is an optional accelerator. It must never make a customer request noticeably slower.
 *
 *  ISOLATION   Request code never "waits for Redis to be healthy". A request only ever waits on a Redis
 *              call when the breaker is closed (Redis proven healthy by the background heartbeat), and
 *              then for at most OP_TIMEOUT_MS (40 ms); `getOrSet` (the hot read path) additionally
 *              HEDGES: if Redis has not answered within HEDGE_MS (10 ms) the database load starts in
 *              parallel and the first result wins. So the worst case on a silently stalled socket is a
 *              few milliseconds, once, before the breaker opens (the heartbeat, every 1 s, normally
 *              opens it before any request notices).
 *  BREAKER     Open whenever the socket is down, a call failed/timed out, or the heartbeat PING failed.
 *              While open every call returns instantly: no I/O, no queue, no timer. The moment it trips,
 *              all calls still in flight are released at once.
 *  RECOVERY    Probed ONLY by the background heartbeat (never by a customer request). Re-enabled after
 *              STABLE_BEATS consecutive good PINGs (more if it flapped within the last minute), so a
 *              flapping Redis does not repeatedly stall requests. Missed invalidations are then replayed
 *              as targeted deletes in the background; there is no cache-wide wipe, so no stampede.
 *  FALLBACK    get() = miss, set() = skipped. getOrSet() adds single-flight and, while Redis is away, a
 *              3 s in-process copy (public data only) so the database is not hammered.
 *  CORRECTNESS Nothing here decides stock, order numbers, payments, coupons or permissions' truth:
 *              those are database transactions/constraints. The order submission lock is best effort.
 */
@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  /** null when Redis is not configured / disabled (REDIS_URL empty or REDIS_ENABLED=false): the app runs database-only. */
  public client: Redis | null = null;
  readonly enabled: boolean;

  private get rc(): Redis {
    return this.client as Redis; // only reached while `ready` (=> a client exists)
  }

  private ready = false; // socket ready (a PING succeeded since the last reconnect)
  private failures = 0; // > 0 => breaker open (down or recovering)
  private okStreak = 0;
  private flaps = 0;
  private recoveredAt = 0;
  private heartbeat: NodeJS.Timeout | null = null;
  private gen = 0; // bumps on every invalidation: a loader that started before one must not cache its result
  private waiters = new Set<() => void>(); // in-flight ops, released the instant the breaker trips
  private lastLogAt = 0;
  private pending = new Set<string>(); // missed invalidations: key, or "pattern:<glob>"
  private pendingOverflow = false;
  private inflight = new Map<string, Promise<unknown>>();
  private local = new Map<string, { v: unknown; exp: number }>();

  constructor(private readonly config: ConfigService) {
    const url = normalizeRedisUrl(this.config.get<string>('REDIS_URL'));
    const off =
      (
        this.config.get<string>('REDIS_ENABLED') ??
        process.env.REDIS_ENABLED ??
        ''
      ).toLowerCase() === 'false';
    const usable = !url || isUsableRedisUrl(url);
    if (url && !usable && !off) {
      // Never echo the value (it may hold a password). Same decision QueueModule makes, so both stay consistent.
      this.logger.error(
        'REDIS_URL is set but is not a valid redis:// or rediss:// URL: Redis and BullMQ are DISABLED, running database-only',
      );
    }
    this.enabled = !!url && usable && !off;
    if (this.enabled)
      this.logger.log(`Redis target configured (${describeRedisUrl(url)})`);
    if (!this.enabled) return; // OPTIONAL accelerator: no URL / disabled => no connection, every call is an instant miss
    this.client = new Redis(url, {
      connectTimeout: 2000,
      commandTimeout: 1000,
      maxRetriesPerRequest: 1,
      keepAlive: 5000, // TCP keep-alive: dead peers are noticed by the OS too
      enableOfflineQueue: false, // never queue commands while disconnected
      retryStrategy: (times) => Math.min(times * 250, 5000), // forever, capped, one attempt at a time
    });
  }

  onModuleInit() {
    if (!this.enabled || !this.client) {
      this.logger.log(
        'Redis is not configured or disabled: running database-only (caching off, no functionality lost)',
      );
      return;
    }
    const down = (why: string) => () => {
      if (this.ready)
        this.logger.warn(
          `Redis ${why}: bypassing cache, serving from the database`,
        );
      this.markDown();
    };
    this.client.on('close', down('connection closed'));
    this.client.on('end', down('connection ended'));
    this.client.on('reconnecting', () => this.markDown());
    this.client.on('error', (err) => this.logRateLimited('error', err));
    this.client.on('ready', () => void this.onReady());
    // The client is created in the constructor and connects immediately: it may already be `ready` before this hook
    // runs, in which case the 'ready' event above was missed. Listeners are registered first, so exactly one of the two
    // paths fires for a given connection (a later reconnect emits 'ready' again through the listener).
    if (this.client.status === 'ready') void this.onReady();
    if (process.env.NODE_ENV !== 'test') {
      this.heartbeat = setInterval(() => void this.beat(), HEARTBEAT_MS);
      this.heartbeat.unref?.();
    }
  }

  async onModuleDestroy() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (!this.client) return;
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }

  // --------------------------------------------------------------------- state

  /** true only when connected AND proven healthy (breaker closed). */
  isAvailable(): boolean {
    return this.ready && this.failures === 0;
  }

  status(): { status: string; available: boolean } {
    return {
      status: this.client?.status ?? 'disabled',
      available: this.isAvailable(),
    };
  }

  private logRateLimited(what: string, err: unknown) {
    const now = Date.now();
    if (now - this.lastLogAt < LOG_EVERY_MS) return;
    this.lastLogAt = now;
    // message only, with any connection string masked
    const msg =
      err instanceof Error
        ? sanitizeJobError(err.message.replace(/redis(s)?:\/\/\S+/gi, 'redis://***'))
        : 'unknown';
    this.logger.warn(`Redis ${what}: ${msg}`);
  }

  private releaseWaiters() {
    const w = [...this.waiters];
    this.waiters.clear();
    w.forEach((release) => release());
  }

  private markDown() {
    this.ready = false;
    this.noteTrip();
    this.releaseWaiters(); // ops already in flight on the dead socket fall back at once
  }

  private noteTrip() {
    if (
      this.failures === 0 &&
      this.recoveredAt &&
      Date.now() - this.recoveredAt < 60_000
    ) {
      this.flaps = Math.min(this.flaps + 1, 6); // it just recovered and is failing again: be more careful
    }
    this.failures = Math.max(1, this.failures + 1);
    this.okStreak = 0;
  }

  private trip(label: string, err: unknown) {
    this.noteTrip();
    this.logRateLimited(label, err);
    this.releaseWaiters();
  }

  private async onReady() {
    try {
      await raceTimeout(this.rc.ping(), 500, 'redis probe');
    } catch (err) {
      this.logRateLimited('probe failed after reconnect', err);
      return; // stays bypassed; the next 'ready' / retry tries again
    }
    this.ready = true;
    // The breaker stays OPEN after an outage: only the heartbeat re-enables Redis, after a stable streak.
    if (this.failures === 0) this.logger.log('Redis ready');
  }

  /** Background liveness check + the ONLY recovery probe. */
  private async beat() {
    if (!this.ready) return;
    try {
      await this.guarded(() => this.rc.ping(), 'heartbeat', PROBE_TIMEOUT_MS);
    } catch (err) {
      if (!(err instanceof TrippedError)) this.trip('heartbeat failed', err);
      return;
    }
    if (this.failures === 0) return;
    this.okStreak += 1;
    if (this.okStreak >= STABLE_BEATS + this.flaps * 2) this.recover();
  }

  private recover() {
    this.failures = 0;
    this.okStreak = 0;
    if (this.recoveredAt && Date.now() - this.recoveredAt > 5 * 60_000)
      this.flaps = 0;
    this.recoveredAt = Date.now();
    this.logger.log('Redis stable: caching re-enabled');
    setImmediate(() => void this.replayPending());
  }

  private guarded<T>(
    op: () => Promise<T>,
    label: string,
    ms = OP_TIMEOUT_MS,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.waiters.delete(onTrip);
        fn();
      };
      const onTrip = () => finish(() => reject(new TrippedError()));
      const timer = setTimeout(
        () =>
          finish(() =>
            reject(new Error(`redis ${label} timed out after ${ms}ms`)),
          ),
        ms,
      );
      this.waiters.add(onTrip);
      op().then(
        (v) => finish(() => resolve(v)),
        (e) =>
          finish(() => reject(e instanceof Error ? e : new Error(String(e)))),
      );
    });
  }

  private async safe<T>(
    label: string,
    op: () => Promise<T>,
    fallback: T,
    invalidation?: string[],
  ): Promise<T> {
    const remember = () => {
      if (!invalidation) return;
      for (const k of invalidation) {
        if (this.pending.size >= MAX_PENDING) this.pendingOverflow = true;
        else this.pending.add(k);
      }
    };
    // not ready, breaker open or still proving stability: instant fallback, no I/O at all
    if (!this.ready || this.failures > 0) {
      remember();
      return fallback;
    }
    try {
      return await this.guarded(op, label);
    } catch (err) {
      if (!(err instanceof TrippedError)) this.trip(`${label} failed`, err);
      remember();
      return fallback;
    }
  }

  // ---------------------------------------------------------------------- cache

  async get<T = string>(key: string): Promise<T | null> {
    const val = await this.safe(
      'get',
      () => this.rc.get(key),
      null as string | null,
    );
    if (!val) return null;
    try {
      return JSON.parse(val) as T;
    } catch {
      return val as unknown as T;
    }
  }

  async set(key: string, value: unknown, ttlSeconds?: number) {
    const payload = typeof value === 'string' ? value : JSON.stringify(value);
    await this.safe<unknown>(
      'set',
      () =>
        ttlSeconds
          ? this.rc.set(key, payload, 'EX', ttlSeconds)
          : this.rc.set(key, payload),
      null,
    );
  }

  async del(key: string) {
    this.gen++;
    this.local.delete(key);
    await this.safe('del', () => this.rc.del(key), 0, [key]);
  }

  async delMany(keys: string[]) {
    if (keys.length === 0) return;
    this.gen++;
    keys.forEach((k) => this.local.delete(k));
    await this.safe(
      'delMany',
      async () => {
        const pipeline = this.rc.pipeline();
        keys.forEach((k) => pipeline.del(k));
        await pipeline.exec();
        return 1;
      },
      0,
      keys,
    );
  }

  async delByPattern(pattern: string) {
    this.gen++;
    const re = new RegExp(
      '^' +
        pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') +
        '$',
    );
    for (const k of this.local.keys()) if (re.test(k)) this.local.delete(k);
    await this.safe(
      'delByPattern',
      async () => {
        for await (const keys of this.rc.scanStream({
          match: pattern,
          count: 200,
        })) {
          if ((keys as string[]).length)
            await this.rc.unlink(...(keys as string[]));
        }
        return 1;
      },
      0,
      [`pattern:${pattern}`],
    );
  }

  /**
   * Cache-aside read with single-flight and HEDGING. PUBLIC, non-user-specific data only (or keys that
   * already include the user). If Redis is bypassed the database load starts immediately; if Redis is
   * merely silent, the database load starts after HEDGE_MS and whichever answers first wins.
   */
  async getOrSet<T>(
    key: string,
    ttlSeconds: number,
    loader: () => Promise<T>,
  ): Promise<T> {
    if (!this.isAvailable()) {
      const hit = this.local.get(key);
      if (hit && hit.exp > Date.now()) return hit.v as T;
      return this.load(key, ttlSeconds, loader);
    }
    const read = this.get<T>(key); // never rejects
    let timer: NodeJS.Timeout | undefined;
    const slow = new Promise<'slow'>((r) => {
      timer = setTimeout(() => r('slow'), HEDGE_MS);
    });
    const first = await Promise.race([read.then((v) => ({ v })), slow]);
    if (timer) clearTimeout(timer);
    if (first !== 'slow') {
      return first.v !== null ? first.v : this.load(key, ttlSeconds, loader);
    }
    // Redis has not answered in HEDGE_MS: do not wait for it any longer
    const loaded = this.load(key, ttlSeconds, loader);
    loaded.catch(() => undefined);
    const winner = await Promise.race([
      read.then((v) => (v !== null ? { v } : null)),
      loaded.then((v) => ({ v })),
    ]);
    return winner ? winner.v : loaded;
  }

  private load<T>(
    key: string,
    ttlSeconds: number,
    loader: () => Promise<T>,
  ): Promise<T> {
    const running = this.inflight.get(key) as Promise<T> | undefined;
    if (running) return running;
    const p = (async () => {
      const startedGen = this.gen;
      try {
        const value = await loader();
        // an invalidation happened while loading: the value may already be stale, so do not cache it
        if (value !== undefined && value !== null && startedGen === this.gen) {
          if (this.isAvailable()) {
            void this.set(key, value, ttlSeconds); // not awaited: caching never delays the response
          } else {
            if (this.local.size >= LOCAL_MAX) this.local.clear();
            this.local.set(key, { v: value, exp: Date.now() + LOCAL_TTL_MS });
          }
        }
        return value;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
    return p;
  }

  /**
   * Best-effort mutual exclusion (e.g. double-click guard). NEVER a correctness mechanism:
   * 'unavailable' means "proceed, the database checks decide".
   */
  async tryLock(
    key: string,
    ttlSeconds: number,
  ): Promise<'acquired' | 'held' | 'unavailable'> {
    return this.safe<'acquired' | 'held' | 'unavailable'>(
      'lock',
      async () =>
        (await this.rc.set(key, '1', 'EX', ttlSeconds, 'NX')) === 'OK'
          ? 'acquired'
          : 'held',
      'unavailable',
    );
  }

  /** Run a queue/producer operation, but never wait on an unavailable or slow Redis (BullMQ mode only). */
  async guardQueue<T>(op: () => Promise<T>, ms = 1500): Promise<T> {
    if (!this.isAvailable()) throw new Error('queue unavailable (Redis down)');
    return raceTimeout(op(), ms, 'queue operation');
  }

  /** Health probe: resolves only when Redis is enabled, healthy and answers PING. Never throws into callers' flow. */
  async ping(): Promise<boolean> {
    if (!this.client || !this.isAvailable()) return false;
    try {
      await raceTimeout(this.client.ping(), 1000, 'redis ping');
      return true;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------- recovery

  private async replayPending() {
    if (!this.isAvailable()) return;
    if (this.pendingOverflow) {
      this.pendingOverflow = false;
      this.pending.clear();
      for (const p of CACHE_PREFIXES) await this.delByPattern(p);
      this.logger.log(
        'Redis recovered: too many missed invalidations, cache prefixes flushed',
      );
      return;
    }
    if (this.pending.size === 0) return;
    const items = [...this.pending];
    this.pending.clear();
    const keys = items.filter((i) => !i.startsWith('pattern:'));
    const patterns = items
      .filter((i) => i.startsWith('pattern:'))
      .map((i) => i.slice(8));
    for (let i = 0; i < keys.length; i += 200) {
      await this.delMany(keys.slice(i, i + 200));
      await new Promise((r) => setImmediate(r)); // yield between batches
    }
    for (const p of patterns) await this.delByPattern(p);
    this.logger.log(
      `Redis recovered: replayed ${items.length} missed cache invalidation(s)`,
    );
  }
}
