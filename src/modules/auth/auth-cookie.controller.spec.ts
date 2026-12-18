import { AuthController } from './auth.controller';
import { GoogleAuthController } from './google/google-auth.controller';
import configuration from '../../config/configuration';
import { CsrfGuard } from '../../common/guards/csrf.guard';
import { AUTH_COOKIE_NAMES, authCookieConfig } from '../../common/auth/auth-cookie';
import { createCsrfToken } from '../../common/auth/csrf';

const config = (mode = 'cookie') => ({ get: (key: string) => ({
  'auth.cookieMode': mode, 'auth.cookieSecure': true, 'auth.cookieSameSite': 'lax', 'auth.cookieDomain': undefined,
  'auth.accessCookieMaxAgeMs': 900_000, 'auth.refreshCookieMaxAgeMs': 604_800_000,
  'cors.origin': ['https://shop.example'], 'webAppUrl': 'https://shop.example', 'jwt.refreshSecret': 'refresh-test-secret',
}[key]), getOrThrow: (key: string) => ({ 'jwt.refreshSecret': 'refresh-test-secret' } as any)[key] } as any);
const response = () => ({ cookie: jest.fn(), clearCookie: jest.fn(), set: jest.fn(), redirect: jest.fn() } as any);
const session = (role = 'CUSTOMER', suffix = '') => ({ accessToken: `access${suffix}`, refreshToken: `refresh${suffix}`, user: { id: 'u1', email: 'u@example.test', role } });

describe('A1 auth controller cookie contract', () => {
  it('defaults to strict cookie authentication when AUTH_COOKIE_MODE is unset', () => {
    expect(authCookieConfig({ get: () => undefined } as any).mode).toBe('cookie');
    const previous = process.env.AUTH_COOKIE_MODE;
    delete process.env.AUTH_COOKIE_MODE;
    try {
      expect(configuration().auth.cookieMode).toBe('cookie');
    } finally {
      if (previous === undefined) delete process.env.AUTH_COOKIE_MODE;
      else process.env.AUTH_COOKIE_MODE = previous;
    }
  });

  it('login sets context-specific HttpOnly cookies and suppresses token JSON in cookie mode', async () => {
    const auth: any = { login: jest.fn().mockResolvedValue(session()) };
    const controller = new AuthController(auth, config()); const res = response();
    const body = await controller.login({} as any, res);
    expect(res.cookie).toHaveBeenCalledWith(AUTH_COOKIE_NAMES.customer.access, 'access', expect.objectContaining({ httpOnly: true, secure: true, maxAge: 900_000, path: '/' }));
    expect(res.cookie).toHaveBeenCalledWith(AUTH_COOKIE_NAMES.customer.refresh, 'refresh', expect.objectContaining({ httpOnly: true, path: '/v1/auth', maxAge: 604_800_000 }));
    expect(body).not.toHaveProperty('accessToken'); expect(body).not.toHaveProperty('refreshToken');
  });

  it('registration sets a customer cookie pair', async () => {
    const auth: any = { register: jest.fn().mockResolvedValue(session()) };
    const res = response(); await new AuthController(auth, config()).register({} as any, res);
    expect(res.cookie.mock.calls.map((x: any[]) => x[0])).toEqual([AUTH_COOKIE_NAMES.customer.access, AUTH_COOKIE_NAMES.customer.refresh]);
  });

  it('admin login sets only the admin cookie pair and omits token fields from the response', async () => {
    const auth: any = { adminLogin: jest.fn().mockResolvedValue(session('ADMIN')) };
    const res = response();
    const body = await new AuthController(auth, config()).adminLogin({} as any, res);
    expect(res.cookie.mock.calls.map((x: any[]) => x[0])).toEqual([AUTH_COOKIE_NAMES.admin.access, AUTH_COOKIE_NAMES.admin.refresh]);
    expect(body).not.toHaveProperty('accessToken');
    expect(body).not.toHaveProperty('refreshToken');
  });

  it('refresh rotates the cookie values and returns no token fields', async () => {
    const auth: any = { refresh: jest.fn().mockResolvedValue(session('CUSTOMER', '-rotated')) };
    const controller = new AuthController(auth, config()); const res = response();
    const req: any = { get: (key: string) => key === 'x-auth-context' ? 'customer' : undefined, cookies: { [AUTH_COOKIE_NAMES.customer.refresh]: 'old' } };
    const body = await controller.refresh(req, res);
    expect(auth.refresh).toHaveBeenCalledWith('old');
    expect(res.cookie).toHaveBeenCalledWith(AUTH_COOKIE_NAMES.customer.refresh, 'refresh-rotated', expect.any(Object));
    expect(body).not.toHaveProperty('refreshToken');
  });

  it('does not clear a context cookie pair when a guest probe has no refresh cookie', async () => {
    const auth: any = { refresh: jest.fn() };
    const controller = new AuthController(auth, config()); const res = response();
    const req: any = { get: (key: string) => key === 'x-auth-context' ? 'admin' : undefined, cookies: {} };
    await expect(controller.refresh(req, res)).rejects.toThrow('AUTH_SESSION_MISSING');
    expect(auth.refresh).not.toHaveBeenCalled();
    expect(res.clearCookie).not.toHaveBeenCalled();
    expect(res.cookie).not.toHaveBeenCalled();
  });

  it('refuses to map an unsupported refresh role into either cookie context', async () => {
    const auth: any = { refresh: jest.fn().mockResolvedValue(session('UNASSIGNED')) };
    const controller = new AuthController(auth, config()); const res = response();
    const req: any = { get: (key: string) => key === 'x-auth-context' ? 'customer' : undefined, cookies: { [AUTH_COOKIE_NAMES.customer.refresh]: 'refresh' } };
    await expect(controller.refresh(req, res)).rejects.toThrow('AUTH_CONTEXT_MISMATCH');
    expect(res.cookie).not.toHaveBeenCalled();
    expect(res.clearCookie).toHaveBeenCalledWith(AUTH_COOKIE_NAMES.customer.access, expect.any(Object));
    expect(res.clearCookie).not.toHaveBeenCalledWith(AUTH_COOKIE_NAMES.admin.access, expect.any(Object));
  });

  it('logout revokes the presented refresh session and clears matching cookies', async () => {
    const auth: any = { logout: jest.fn().mockResolvedValue({ success: true }) };
    const controller = new AuthController(auth, config()); const res = response();
    const req: any = { get: (key: string) => key === 'x-auth-context' ? 'admin' : undefined, cookies: { [AUTH_COOKIE_NAMES.admin.refresh]: 'r' } };
    await controller.logout(req, res);
    expect(auth.logout).toHaveBeenCalledWith('r');
    expect(res.clearCookie).toHaveBeenCalledWith(AUTH_COOKIE_NAMES.admin.access, expect.objectContaining({ path: '/' }));
    expect(res.clearCookie).toHaveBeenCalledWith(AUTH_COOKIE_NAMES.admin.refresh, expect.objectContaining({ path: '/v1/auth' }));
  });

  it('logout clears the selected cookies when the refresh token is already invalid', async () => {
    const auth: any = { logout: jest.fn().mockRejectedValue(new Error('invalid refresh')) };
    const controller = new AuthController(auth, config()); const res = response();
    const req: any = { get: (key: string) => key === 'x-auth-context' ? 'customer' : undefined, cookies: {} };
    await expect(controller.logout(req, res)).rejects.toThrow('AUTH_SESSION_MISSING');
    expect(auth.logout).not.toHaveBeenCalled();
    expect(res.clearCookie).toHaveBeenCalledWith(AUTH_COOKIE_NAMES.customer.access, expect.objectContaining({ path: '/' }));
    expect(res.clearCookie).toHaveBeenCalledWith(AUTH_COOKIE_NAMES.customer.refresh, expect.objectContaining({ path: '/v1/auth' }));
  });

  it('refresh failure clears the selected HttpOnly cookie pair', async () => {
    const auth: any = { refresh: jest.fn().mockRejectedValue(new Error('invalid')) };
    const controller = new AuthController(auth, config()); const res = response();
    const req: any = { get: (key: string) => key === 'x-auth-context' ? 'customer' : undefined, cookies: { [AUTH_COOKIE_NAMES.customer.refresh]: 'stale' } };
    await expect(controller.refresh(req, res)).rejects.toThrow('invalid');
    expect(res.clearCookie).toHaveBeenCalledWith(AUTH_COOKIE_NAMES.customer.access, expect.objectContaining({ path: '/' }));
    expect(res.clearCookie).toHaveBeenCalledWith(AUTH_COOKIE_NAMES.customer.refresh, expect.objectContaining({ path: '/v1/auth' }));
  });

  it('ambiguous cookie-mode refresh without a context never clears both sessions', async () => {
    const auth: any = { refresh: jest.fn() };
    const controller = new AuthController(auth, config()); const res = response();
    const req: any = { get: () => undefined, cookies: {
      [AUTH_COOKIE_NAMES.customer.refresh]: 'customer-refresh',
      [AUTH_COOKIE_NAMES.admin.refresh]: 'admin-refresh',
    } };
    await expect(controller.refresh(req, res)).rejects.toThrow('AUTH_CONTEXT_REQUIRED');
    expect(res.clearCookie).not.toHaveBeenCalled();
    expect(auth.refresh).not.toHaveBeenCalled();
  });

  it('legacy compatibility cleanup with an explicit context preserves the other context', async () => {
    const auth: any = { logout: jest.fn().mockRejectedValue(new Error('invalid refresh')) };
    const controller = new AuthController(auth, config('legacy')); const res = response();
    const req: any = { body: { refreshToken: 'customer-refresh' }, get: (key: string) => key === 'x-auth-context' ? 'customer' : undefined, cookies: {
      [AUTH_COOKIE_NAMES.customer.refresh]: 'customer-refresh',
      [AUTH_COOKIE_NAMES.admin.refresh]: 'admin-refresh',
    } };
    await expect(controller.logout(req, res)).rejects.toThrow('invalid refresh');
    expect(res.clearCookie).toHaveBeenCalledWith(AUTH_COOKIE_NAMES.customer.access, expect.any(Object));
    expect(res.clearCookie).not.toHaveBeenCalledWith(AUTH_COOKIE_NAMES.admin.access, expect.any(Object));
  });

  it('CSRF bootstrap reuses a still-valid signed token across page reloads and tabs', () => {
    const controller = new AuthController({} as any, config()); const res = response();
    const token = createCsrfToken('refresh-test-secret');
    const req: any = { get: (key: string) => key === 'origin' ? 'https://shop.example' : undefined, cookies: { bikubuy_csrf: token } };
    expect(controller.csrf(req, res)).toEqual({ csrfToken: token });
    expect(res.cookie).toHaveBeenCalledWith('bikubuy_csrf', token, expect.objectContaining({ httpOnly: false }));
  });

  it('Google OAuth callback exchanges its one-time ticket server-side and sets cookies without URL tokens', async () => {
    const google: any = {
      handleCallback: jest.fn().mockResolvedValue('https://shop.example/account/google/callback?ticket=one-time'),
      exchangeTicket: jest.fn().mockResolvedValue({ ...session(), returnTo: '/account' }),
    };
    const controller = new GoogleAuthController(google, config()); const res = response();
    await controller.callback(undefined, undefined, undefined, { cookies: {} } as any, res);
    expect(google.exchangeTicket).toHaveBeenCalledWith('one-time');
    expect(res.cookie).toHaveBeenCalledWith(AUTH_COOKIE_NAMES.customer.access, 'access', expect.any(Object));
    expect(res.redirect.mock.calls[0][1]).toContain('cookieAuth=1');
    expect(res.redirect.mock.calls[0][1]).not.toContain('ticket=');
  });

  it('cookie mode stores Google link tickets in an HttpOnly scoped cookie and removes them from the redirect URL', async () => {
    const google: any = { handleCallback: jest.fn().mockResolvedValue('https://shop.example/account/login?google_error=link_required&google_link=one-time') };
    const controller = new GoogleAuthController(google, config()); const res = response();
    await controller.callback(undefined, undefined, undefined, { cookies: {} } as any, res);
    expect(res.cookie).toHaveBeenCalledWith('bikubuy_google_link', 'one-time', expect.objectContaining({ httpOnly: true, secure: true, path: '/v1/auth/google/link', maxAge: 600_000 }));
    expect(res.redirect.mock.calls[0][1]).not.toContain('google_link=');
  });

  it('Google linking consumes the HttpOnly ticket cookie and clears it after success', async () => {
    const google: any = { linkWithPassword: jest.fn().mockResolvedValue({ ...session(), returnTo: '/account' }) };
    const controller = new GoogleAuthController(google, config()); const res = response();
    const body = await controller.link({ password: 'correct horse' } as any, { cookies: { bikubuy_google_link: 'one-time' } } as any, res);
    expect(google.linkWithPassword).toHaveBeenCalledWith('one-time', 'correct horse');
    expect(res.clearCookie).toHaveBeenCalledWith('bikubuy_google_link', expect.objectContaining({ path: '/v1/auth/google/link' }));
    expect(body).not.toHaveProperty('accessToken');
    expect(body).not.toHaveProperty('refreshToken');
  });

  it('CSRF guard rejects untrusted origins and allows a trusted frontend with matching token', () => {
    const guard = new CsrfGuard(config());
    const token = createCsrfToken('refresh-test-secret');
    const run = (origin: string, header: string) => guard.canActivate({ switchToHttp: () => ({ getRequest: () => ({
      method: 'POST', path: '/v1/auth/login', cookies: { bikubuy_csrf: token },
      get: (key: string) => key === 'origin' ? origin : key === 'x-csrf-token' ? header : undefined,
    }) }) } as any);
    expect(() => run('https://attacker.example', token)).toThrow();
    expect(run('https://shop.example', token)).toBe(true);
  });

  it('legacy mode keeps Bearer requests working but requires CSRF on unsafe cookie-authenticated requests', () => {
    const guard = new CsrfGuard(config('legacy'));
    const make = (authorization?: string) => ({ method: 'POST', path: '/v1/orders', cookies: { [AUTH_COOKIE_NAMES.customer.access]: 'a' }, get: (k: string) => k === 'authorization' ? authorization : undefined });
    const run = (req: any) => guard.canActivate({ switchToHttp: () => ({ getRequest: () => req }) } as any);
    expect(run(make('Bearer old-token'))).toBe(true);
    expect(() => run(make())).toThrow();
  });
});
