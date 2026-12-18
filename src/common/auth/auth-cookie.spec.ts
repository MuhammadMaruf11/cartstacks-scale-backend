import { AUTH_COOKIE_NAMES, authCookieConfig, durationMs, extractAccessToken, refreshTokenFromRequest } from './auth-cookie';
import { createCsrfToken, csrfTokenMatches, isTrustedOrigin, requiresCsrf } from './csrf';
import { envSchema } from '../../config/env.validation';

describe('A1 authentication cookie primitives', () => {
  const cfg = authCookieConfig({ get: (key: string) => ({
    'auth.cookieMode': 'cookie', 'auth.cookieSecure': true, 'auth.cookieSameSite': 'none',
    'auth.cookieDomain': undefined, 'auth.accessCookieMaxAgeMs': 900_000, 'auth.refreshCookieMaxAgeMs': 604_800_000,
  } as Record<string, unknown>)[key] } as any);

  it('parses supported durations and rejects invalid or overflowing values', () => {
    expect(durationMs('15m')).toBe(900_000);
    expect(durationMs('7d')).toBe(604_800_000);
    expect(() => durationMs('2w')).toThrow();
    expect(() => durationMs('999999999999999999999d')).toThrow();
  });

  it('extracts context-specific cookies and never falls back to bearer in cookie mode', () => {
    const req: any = { get: (key: string) => key === 'authorization' ? 'Bearer readable-token' : 'customer', cookies: { [AUTH_COOKIE_NAMES.customer.access]: 'cookie-token' } };
    expect(extractAccessToken(req, 'cookie')).toBe('cookie-token');
    expect(extractAccessToken(req, 'legacy')).toBe('readable-token');
    expect(extractAccessToken({ get: () => 'Bearer readable-token', cookies: {} } as any, 'cookie')).toBeNull();
  });

  it('requires refresh cookies in cookie mode and never accepts a body token', () => {
    const req: any = { get: () => 'customer', cookies: {}, body: { refreshToken: 'body-token' } };
    expect(() => refreshTokenFromRequest(req, cfg)).toThrow();
    req.cookies[AUTH_COOKIE_NAMES.customer.refresh] = 'cookie-refresh';
    expect(refreshTokenFromRequest(req, cfg)).toBe('cookie-refresh');
  });

  it('requires CSRF for unsafe requests with auth cookies and session endpoints', () => {
    expect(requiresCsrf({ method: 'POST', path: '/v1/auth/login', cookies: {} } as any)).toBe(true);
    expect(requiresCsrf({ method: 'POST', path: '/v1/orders', cookies: { [AUTH_COOKIE_NAMES.customer.access]: 'x' } } as any)).toBe(true);
    expect(requiresCsrf({ method: 'GET', path: '/v1/orders', cookies: { [AUTH_COOKIE_NAMES.customer.access]: 'x' } } as any)).toBe(false);
  });

  it('keeps Google authorization redirects safe-method exempt while guarding OAuth ticket POSTs', () => {
    for (const path of ['/v1/auth/google/start', '/v1/auth/google/callback']) {
      expect(requiresCsrf({ method: 'GET', path, cookies: {} } as any)).toBe(false);
    }
    for (const path of ['/v1/auth/google/exchange', '/v1/auth/google/link']) {
      expect(requiresCsrf({ method: 'POST', path, cookies: {} } as any)).toBe(true);
    }
  });

  it('validates signed double-submit CSRF values and accepts only exact trusted origins', () => {
    const secret = 'refresh-secret-for-csrf-tests';
    const token = createCsrfToken(secret);
    const req: any = { method: 'POST', path: '/v1/orders', cookies: { bikubuy_csrf: token }, get: (key: string) => key === 'origin' ? 'https://shop.example' : key === 'x-csrf-token' ? token : undefined };
    expect(csrfTokenMatches(req, secret)).toBe(true);
    expect(isTrustedOrigin(req, ['https://shop.example'])).toBe(true);
    expect(isTrustedOrigin({ ...req, get: (key: string) => key === 'origin' ? 'https://evil.example' : req.get(key) }, ['https://shop.example'])).toBe(false);
    expect(csrfTokenMatches({ ...req, get: (key: string) => key === 'x-csrf-token' ? 'different' : req.get(key) }, secret)).toBe(false);
    const forged = `${token.split('.')[0]}.${'A'.repeat(43)}`;
    expect(csrfTokenMatches({ ...req, cookies: { bikubuy_csrf: forged }, get: (key: string) => key === 'x-csrf-token' ? forged : req.get(key) }, secret)).toBe(false);
  });

  it('rejects wildcard credentialed CORS origins and insecure SameSite=None configuration', () => {
    const base = { NODE_ENV: 'development', DATABASE_URL: 'postgresql://unused', JWT_ACCESS_SECRET: 'a'.repeat(32), JWT_REFRESH_SECRET: 'b'.repeat(32) };
    expect(envSchema.safeParse({ ...base, CORS_ORIGINS: '*' }).success).toBe(false);
    expect(envSchema.safeParse({ ...base, CORS_ORIGINS: 'https://shop.example', AUTH_COOKIE_SAME_SITE: 'none' }).success).toBe(false);
    expect(envSchema.safeParse({ ...base, CORS_ORIGINS: 'https://shop.example', AUTH_COOKIE_SAME_SITE: 'none', AUTH_COOKIE_SECURE: 'true' }).success).toBe(true);
  });
});
