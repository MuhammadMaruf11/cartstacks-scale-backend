import {
  describeRedisUrl,
  isUsableRedisUrl,
  normalizeRedisUrl,
  redisConnectionFromUrl,
} from './redis-connection';

describe('redisConnectionFromUrl: provider URL parsing and TLS compatibility', () => {
  it('Render Key Value INTERNAL url (redis://host:6379, no credentials, no TLS)', () => {
    const c = redisConnectionFromUrl('redis://red-abc123xyz:6379');
    expect(c).toMatchObject({ host: 'red-abc123xyz', port: 6379 });
    expect(c.tls).toBeUndefined();
    expect(c.password).toBeUndefined();
    expect(c.username).toBeUndefined();
  });

  it('defaults the port to 6379 when the URL omits it', () => {
    expect(redisConnectionFromUrl('redis://red-abc123xyz').port).toBe(6379);
  });

  it('Render Key Value EXTERNAL url (rediss://user:password@host:6379) enables TLS and carries credentials', () => {
    const c = redisConnectionFromUrl('rediss://red-abc:s3cret@oregon-keyvalue.render.com:6379');
    expect(c.tls).toEqual({});
    expect(c.host).toBe('oregon-keyvalue.render.com');
    expect(c.username).toBe('red-abc');
    expect(c.password).toBe('s3cret');
  });

  it('password-only form (redis://:pw@host) has no username', () => {
    const c = redisConnectionFromUrl('redis://:pw@host:6380');
    expect(c.username).toBeUndefined();
    expect(c.password).toBe('pw');
    expect(c.port).toBe(6380);
  });

  it('percent-encoded credentials are decoded', () => {
    const c = redisConnectionFromUrl('redis://default:p%40ss%2Fw%3Ard@host:6379');
    expect(c.password).toBe('p@ss/w:rd');
  });

  it('database index in the path is honoured; a non-numeric path is ignored', () => {
    expect(redisConnectionFromUrl('redis://host:6379/2').db).toBe(2);
    expect(redisConnectionFromUrl('redis://host:6379/').db).toBeUndefined();
    expect(redisConnectionFromUrl('redis://host:6379/abc').db).toBeUndefined();
  });

  it('IPv6 literal host has its brackets removed', () => {
    expect(redisConnectionFromUrl('redis://[::1]:6379').host).toBe('::1');
  });

  it('reconnects forever with capped backoff and a short connect timeout (no provider assumptions)', () => {
    const c = redisConnectionFromUrl('redis://host:6379');
    expect(c.connectTimeout).toBe(5000);
    expect(c.retryStrategy(1)).toBe(250);
    expect(c.retryStrategy(100)).toBe(5000);
  });

  it('a value wrapped in quotes (common dashboard paste) is accepted', () => {
    expect(redisConnectionFromUrl('"redis://red-abc:6379"').host).toBe('red-abc');
    expect(redisConnectionFromUrl("'rediss://u:p@h:6379'").tls).toEqual({});
    expect(normalizeRedisUrl('  "redis://h:6379"  ')).toBe('redis://h:6379');
  });

  it('rejects other protocols and garbage, and never echoes the value (it may contain a password)', () => {
    expect(() => redisConnectionFromUrl('https://user:topsecret@host')).toThrow(/redis:\/\/ or rediss:\/\//);
    let msg = '';
    try {
      redisConnectionFromUrl('not a url topsecret');
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/not a valid URL/);
    expect(msg).not.toContain('topsecret');
  });

  it('contains no provider-specific hostnames or assumptions in the parsed result', () => {
    const c = redisConnectionFromUrl('redis://some-host:6379');
    expect(JSON.stringify(c)).not.toMatch(/upstash/i);
  });
});

describe('isUsableRedisUrl / describeRedisUrl', () => {
  it('valid redis:// and rediss:// URLs are usable; empty, undefined, wrong protocol and garbage are not', () => {
    expect(isUsableRedisUrl('redis://red-abc:6379')).toBe(true);
    expect(isUsableRedisUrl('rediss://u:p@h:6379')).toBe(true);
    expect(isUsableRedisUrl('')).toBe(false);
    expect(isUsableRedisUrl(undefined)).toBe(false);
    expect(isUsableRedisUrl('https://example.com')).toBe(false);
    expect(isUsableRedisUrl('red-abc:6379')).toBe(false);
  });

  it('the log description never contains host, username or password', () => {
    const d = describeRedisUrl('rediss://red-user:hunter2@my-private-host.example:6379');
    expect(d).toBe('rediss, tls=on, auth=password');
    expect(d).not.toMatch(/hunter2|red-user|my-private-host/);
    expect(describeRedisUrl('redis://red-abc:6379')).toBe('redis, tls=off, auth=none');
    expect(describeRedisUrl('garbage')).toBe('unparseable');
  });
});
