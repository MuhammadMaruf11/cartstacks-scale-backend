/**
 * BullMQ connection settings derived from REDIS_URL.
 *
 * BullMQ hands its `connection` object straight to ioredis as OPTIONS. A `{ url }` key is not an ioredis option, so
 * relying on it can silently leave BullMQ pointed at the default 127.0.0.1:6379 while RedisService (which does pass the
 * URL string to ioredis) is perfectly healthy — jobs then pile up with no worker able to reach them. Parsing the URL
 * into explicit host / port / username / password / db / tls removes that ambiguity entirely.
 *
 * Pure function (no Nest / ioredis imports) so it is unit-testable without any dependency installed.
 */
export interface BullRedisConnection {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db?: number;
  tls?: Record<string, never>;
  connectTimeout: number;
  retryStrategy: (times: number) => number;
}

/**
 * Single normalisation used by BOTH RedisService and BullMQ: trims and strips one pair of wrapping quotes (a very
 * common way a value gets pasted into a dashboard). Before this, RedisService only trimmed while BullMQ also stripped
 * quotes, so a quoted REDIS_URL could leave one client connected and the other failing.
 */
export function normalizeRedisUrl(rawUrl: string | undefined | null): string {
  return (rawUrl ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
}

/**
 * true only for a non-empty value that parses as redis:// or rediss://. Used so a malformed REDIS_URL (e.g. a pasted
 * dashboard label or an https:// URL) switches the app to database-only operation with a loud log line instead of
 * throwing during module construction and crash-looping the whole API on boot.
 */
export function isUsableRedisUrl(rawUrl: string | undefined | null): boolean {
  try {
    redisConnectionFromUrl(normalizeRedisUrl(rawUrl));
    return true;
  } catch {
    return false;
  }
}

/** Secret-free description for logs: never the host, user or password. */
export function describeRedisUrl(rawUrl: string | undefined | null): string {
  try {
    const u = new URL(normalizeRedisUrl(rawUrl));
    return `${u.protocol.replace(':', '')}, tls=${u.protocol === 'rediss:' ? 'on' : 'off'}, auth=${u.password ? 'password' : 'none'}`;
  } catch {
    return 'unparseable';
  }
}

export function redisConnectionFromUrl(rawUrl: string): BullRedisConnection {
  const trimmed = normalizeRedisUrl(rawUrl);
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    // Never echo the value: it may contain a password.
    throw new Error(
      'REDIS_URL is not a valid URL (expected redis://[user:password@]host[:port][/db])',
    );
  }
  if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') {
    throw new Error('REDIS_URL must start with redis:// or rediss://');
  }
  const dbRaw = u.pathname.replace(/^\//, '');
  const db = /^\d+$/.test(dbRaw) ? parseInt(dbRaw, 10) : undefined;
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''), // IPv6 literal brackets
    port: u.port ? parseInt(u.port, 10) : 6379,
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    ...(db !== undefined ? { db } : {}),
    ...(u.protocol === 'rediss:' ? { tls: {} } : {}),
    // an unreachable Redis is detected quickly; reconnect forever with capped backoff (same policy as before)
    connectTimeout: 5000,
    retryStrategy: (times: number) => Math.min(times * 250, 5000),
  };
}
