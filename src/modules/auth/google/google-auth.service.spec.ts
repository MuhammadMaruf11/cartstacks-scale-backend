import { ConflictException, UnauthorizedException } from '@nestjs/common';
// GoogleAuthService receives a mocked auth object in these unit tests; avoid loading AuthService's unrelated SMTP dependency.
jest.mock('../auth.service', () => ({ AuthService: class AuthService {} }));
import { GoogleAuthService } from './google-auth.service';
import { deriveKey, signToken } from './google-oauth.util';

const SECRET = 'j'.repeat(32);
const KEY = deriveKey(SECRET);

function idToken(over: Record<string, unknown> = {}, nonce = 'NONCE') {
  const payload = {
    iss: 'https://accounts.google.com', aud: 'client-1', exp: Math.floor(Date.now() / 1000) + 600,
    nonce, sub: 'sub-1', email: 'jane@example.com', email_verified: true, name: 'Jane', ...over,
  };
  return `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
}

function make(opts: { users?: any[]; identities?: { googleSub: string; userId: string }[] } = {}) {
  const users = opts.users ?? [];
  const identities = opts.identities ?? [];
  const consumed = new Set<string>();
  const inserts: string[] = [];
  const text = (sql: any) => (sql.strings as string[]).join('?');
  const prisma: any = {
    $queryRaw: jest.fn(async (sql: any) => {
      const t = text(sql);
      if (t.includes('FROM google_identities WHERE "googleSub" = ? OR')) {
        return identities.filter((i) => i.googleSub === sql.values[0] || i.userId === sql.values[1]);
      }
      if (t.includes('FROM google_identities WHERE "googleSub"')) return identities.filter((i) => i.googleSub === sql.values[0]);
      if (t.includes('FROM google_identities WHERE "userId"')) return identities.filter((i) => i.userId === sql.values[0]);
      if (t.includes('INSERT INTO rate_limit_counters')) {
        const k = String(sql.values[0]);
        if (consumed.has(k)) return [];
        consumed.add(k);
        return [{ key: k }];
      }
      return [];
    }),
    $executeRaw: jest.fn(async (sql: any) => {
      const t = text(sql);
      if (t.includes('INSERT INTO google_identities')) {
        inserts.push(String(sql.values[0]));
        identities.push({ googleSub: sql.values[0], userId: sql.values[1] });
      }
      return 1;
    }),
    user: {
      findUnique: jest.fn(async ({ where }: any) => users.find((u) => u.id === where.id) ?? null),
      create: jest.fn(async ({ data }: any) => {
        const u = { id: `new-${users.length + 1}`, isActive: true, ...data };
        users.push(u);
        return u;
      }),
    },
  };
  prisma.$transaction = async (cb: any) => cb({ user: prisma.user, $executeRaw: prisma.$executeRaw });
  const auth: any = {
    findCustomerByEmail: jest.fn(async (e: string) => users.find((u) => u.email.toLowerCase() === e.toLowerCase()) ?? null),
    startCustomerSession: jest.fn(async (u: any) => ({ accessToken: 'a', refreshToken: 'r', user: { id: u.id, email: u.email, name: u.name, role: u.role } })),
    verifyCustomerPassword: jest.fn(async (e: string, p: string) => {
      const u = users.find((x) => x.email === e);
      if (!u || p !== 'right-password') throw new UnauthorizedException('Invalid credentials');
      return u;
    }),
  };
  const config: any = { getOrThrow: () => SECRET, get: (k: string) => (k === 'webAppUrl' ? 'https://shop.example.com' : undefined) };
  const svc = new GoogleAuthService(prisma, config, auth);
  return { svc, prisma, auth, users, identities, inserts };
}

const cookieFor = (over: Record<string, unknown> = {}) =>
  signToken(KEY, 'gstate', { state: 'ST', nonce: 'NONCE', verifier: 'V', returnTo: '/checkout', ...over }, 600);
const mockToken = (ok: boolean, body: unknown = { id_token: idToken() }) => {
  (global as any).fetch = jest.fn(async () => ({ ok, status: ok ? 200 : 400, json: async () => body }));
};
const params = (url: string) => new URL(url).searchParams;
const customer = (over: Record<string, unknown> = {}) => ({ id: 'u1', email: 'jane@example.com', name: 'Jane', role: 'CUSTOMER', isActive: true, ...over });

beforeEach(() => {
  process.env.GOOGLE_CLIENT_ID = 'client-1';
  process.env.GOOGLE_CLIENT_SECRET = 'secret-1';
  process.env.GOOGLE_REDIRECT_URI = 'https://api.example.com/v1/auth/google/callback';
  delete process.env.GOOGLE_PHONE_SCOPE_ENABLED;
});
afterEach(() => {
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.GOOGLE_REDIRECT_URI;
  delete process.env.GOOGLE_PHONE_SCOPE_ENABLED;
});

describe('GoogleAuthService.start', () => {
  it('missing configuration redirects to the storefront with not_configured and sets no cookie', () => {
    delete process.env.GOOGLE_CLIENT_SECRET;
    const r = make().svc.start('/checkout');
    expect(r.cookie).toBeUndefined();
    expect(params(r.redirectUrl).get('google_error')).toBe('not_configured');
    expect(r.redirectUrl.startsWith('https://shop.example.com/account/login')).toBe(true);
  });
  it('builds the Google URL (state, nonce, PKCE) and a cookie; the client secret never appears', () => {
    const r = make().svc.start('//evil.com');
    const authorization = new URL(r.redirectUrl);
    expect(authorization.origin + authorization.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(authorization.searchParams.get('client_id')).toBe('client-1');
    expect(authorization.searchParams.get('redirect_uri')).toBe('https://api.example.com/v1/auth/google/callback');
    expect(authorization.searchParams.get('response_type')).toBe('code');
    expect(authorization.searchParams.get('scope')).toBe('openid email profile');
    expect(authorization.searchParams.get('prompt')).toBe('select_account');
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorization.searchParams.get('code_challenge')).toBeTruthy();
    expect(authorization.searchParams.get('nonce')).toBeTruthy();
    expect(authorization.searchParams.get('state')).toBeTruthy();
    expect(r.redirectUrl).not.toContain('secret-1');
    expect(r.cookie).toBeTruthy();
  });

  it.each(['false', 'true'])('always requests exactly basic identity scopes when GOOGLE_PHONE_SCOPE_ENABLED=%s', (enabled) => {
    process.env.GOOGLE_PHONE_SCOPE_ENABLED = enabled;
    const authorization = new URL(make().svc.start('/').redirectUrl);
    expect(authorization.searchParams.get('scope')).toBe('openid email profile');
  });
});

describe('GoogleAuthService.handleCallback (never throws, always a storefront redirect)', () => {
  it('cancelled consent (access_denied)', async () => {
    expect(params(await make().svc.handleCallback({ error: 'access_denied' }, cookieFor())).get('google_error')).toBe('cancelled');
  });
  it('other provider error', async () => {
    expect(params(await make().svc.handleCallback({ error: 'server_error' }, cookieFor())).get('google_error')).toBe('exchange_failed');
  });
  it('missing cookie, wrong state, tampered cookie and missing code are all invalid_state, and Google is never called', async () => {
    mockToken(true);
    const { svc } = make();
    for (const [q, c] of [
      [{ code: 'c', state: 'ST' }, undefined],
      [{ code: 'c', state: 'WRONG' }, cookieFor()],
      [{ code: 'c', state: 'ST' }, cookieFor() + 'x'],
      [{ state: 'ST' }, cookieFor()],
    ] as const) {
      expect(params(await svc.handleCallback(q as any, c as any)).get('google_error')).toBe('invalid_state');
    }
    expect((global as any).fetch).not.toHaveBeenCalled();
  });
  it('not configured', async () => {
    delete process.env.GOOGLE_CLIENT_ID;
    expect(params(await make().svc.handleCallback({ code: 'c', state: 'ST' }, cookieFor())).get('google_error')).toBe('not_configured');
  });
  it('token endpoint failure and a network error are reported, not thrown', async () => {
    mockToken(false);
    expect(params(await make().svc.handleCallback({ code: 'c', state: 'ST' }, cookieFor())).get('google_error')).toBe('exchange_failed');
    (global as any).fetch = jest.fn(async () => { throw new Error('network'); });
    expect(params(await make().svc.handleCallback({ code: 'c', state: 'ST' }, cookieFor())).get('google_error')).toBe('server_error');
  });
  it('nonce mismatch -> invalid_token; unverified e-mail -> email_unverified (nothing created)', async () => {
    const m = make();
    mockToken(true, { id_token: idToken({}, 'OTHER') });
    expect(params(await m.svc.handleCallback({ code: 'c', state: 'ST' }, cookieFor())).get('google_error')).toBe('invalid_token');
    mockToken(true, { id_token: idToken({ email_verified: false }) });
    expect(params(await m.svc.handleCallback({ code: 'c', state: 'ST' }, cookieFor())).get('google_error')).toBe('email_unverified');
    expect(m.users).toHaveLength(0);
  });
  it('new e-mail: a CUSTOMER account and the Google link are created, and the redirect carries only a one-time ticket', async () => {
    mockToken(true);
    const m = make();
    const url = await m.svc.handleCallback({ code: 'c', state: 'ST' }, cookieFor());
    expect(url.startsWith('https://shop.example.com/account/google/callback?ticket=')).toBe(true);
    expect(m.users).toHaveLength(1);
    expect(m.users[0]).toMatchObject({ email: 'jane@example.com', role: 'CUSTOMER' });
    expect(m.users[0].passwordHash).toBeTruthy();
    expect(m.inserts).toEqual(['sub-1']);
    expect(url).not.toMatch(/accessToken|refreshToken/);
  });
  it('existing password account is NOT auto-linked: link_required with a link ticket, nothing inserted', async () => {
    mockToken(true);
    const m = make({ users: [customer()] });
    const url = await m.svc.handleCallback({ code: 'c', state: 'ST' }, cookieFor());
    expect(params(url).get('google_error')).toBe('link_required');
    expect(params(url).get('google_link')).toBeTruthy();
    expect(m.inserts).toHaveLength(0);
    expect(m.auth.startCustomerSession).not.toHaveBeenCalled();
  });
  it('admin/staff and deactivated accounts never sign in or link through Google', async () => {
    mockToken(true);
    expect(params(await make({ users: [customer({ role: 'ADMIN' })] }).svc.handleCallback({ code: 'c', state: 'ST' }, cookieFor())).get('google_error')).toBe('account_not_eligible');
    expect(params(await make({ users: [customer({ isActive: false })] }).svc.handleCallback({ code: 'c', state: 'ST' }, cookieFor())).get('google_error')).toBe('account_disabled');
  });
  it('an account already tied to a DIFFERENT Google account is refused', async () => {
    mockToken(true);
    const m = make({ users: [customer()], identities: [{ googleSub: 'someone-else', userId: 'u1' }] });
    expect(params(await m.svc.handleCallback({ code: 'c', state: 'ST' }, cookieFor())).get('google_error')).toBe('account_not_eligible');
  });
  it('a linked sub signs in to its user even if the Google e-mail changed', async () => {
    mockToken(true, { id_token: idToken({ email: 'new-address@example.com' }) });
    const m = make({ users: [customer()], identities: [{ googleSub: 'sub-1', userId: 'u1' }] });
    const url = await m.svc.handleCallback({ code: 'c', state: 'ST' }, cookieFor());
    expect(url).toContain('/account/google/callback?ticket=');
    expect(m.users).toHaveLength(1);
  });
});

describe('GoogleAuthService.exchangeTicket / linkWithPassword', () => {
  const redeemable = async (m: ReturnType<typeof make>) => {
    mockToken(true);
    return params(await m.svc.handleCallback({ code: 'c', state: 'ST' }, cookieFor())).get('ticket')!;
  };
  it('a ticket issues the normal session exactly once', async () => {
    const m = make({ users: [customer()], identities: [{ googleSub: 'sub-1', userId: 'u1' }] });
    const t = await redeemable(m);
    const s: any = await m.svc.exchangeTicket(t);
    expect(s).toMatchObject({ accessToken: 'a', refreshToken: 'r', returnTo: '/checkout' });
    await expect(m.svc.exchangeTicket(t)).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('garbage, expired and wrong-purpose tickets are refused', async () => {
    const m = make({ users: [customer()] });
    await expect(m.svc.exchangeTicket('nope')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(m.svc.exchangeTicket(signToken(KEY, 'glink', { uid: 'u1', jti: 'j' }, 60))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(m.svc.exchangeTicket(signToken(KEY, 'gticket', { uid: 'u1', jti: 'j' }, -5))).rejects.toBeInstanceOf(UnauthorizedException);
  });
  const linkTicket = () => signToken(KEY, 'glink', { sub: 'sub-1', email: 'jane@example.com', jti: 'jl', returnTo: '/account' }, 600);
  it('link requires the account password: a wrong password links nothing', async () => {
    const m = make({ users: [customer()] });
    await expect(m.svc.linkWithPassword(linkTicket(), 'wrong')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(m.inserts).toHaveLength(0);
  });
  it('the right password links Google and returns the normal session', async () => {
    const m = make({ users: [customer()] });
    const s: any = await m.svc.linkWithPassword(linkTicket(), 'right-password');
    expect(m.inserts).toEqual(['sub-1']);
    expect(s.accessToken).toBe('a');
  });
  it('an already-linked account or Google id gives 409, and a forged link ticket is refused', async () => {
    const m = make({ users: [customer()], identities: [{ googleSub: 'sub-1', userId: 'someone' }] });
    await expect(m.svc.linkWithPassword(linkTicket(), 'right-password')).rejects.toBeInstanceOf(ConflictException);
    await expect(m.svc.linkWithPassword('forged', 'right-password')).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
