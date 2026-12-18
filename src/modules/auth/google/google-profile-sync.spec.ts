import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// The suite supplies a fake AuthService; don't load its unrelated SMTP dependency.
jest.mock('../auth.service', () => ({ AuthService: class AuthService {} }));
import { GoogleAuthService } from './google-auth.service';
import { deriveKey, signToken } from './google-oauth.util';
import { extractGoogleProfileExtras, planGoogleProfileSync, sanitizeGooglePicture } from './google-profile-sync.util';

// MINI PHASE 00E4 - Google name / picture sync. Runs the REAL GoogleAuthService (real claim checks, real state/ticket
// signing); Prisma, AuthService and Google's token endpoint are faked.
// Real Jest: `npx jest google-profile-sync`; offline: `npm run test:00e4-google-profile-sync`.
const SECRET = 'j'.repeat(32);
const KEY = deriveKey(SECRET);
const PIC = 'https://lh3.googleusercontent.com/a/ACg8ocJ-photo=s96-c';
const UPLOADED = 'https://res.cloudinary.com/demo/image/upload/v1/ecommerce/customer-profiles/mine.png';

function idToken(over: Record<string, unknown> = {}) {
  const payload = {
    iss: 'https://accounts.google.com', aud: 'client-1', exp: Math.floor(Date.now() / 1000) + 600,
    nonce: 'NONCE', sub: 'sub-1', email: 'jane@example.com', email_verified: true, name: 'Jane Google', picture: PIC, ...over,
  };
  for (const k of Object.keys(payload)) if ((payload as any)[k] === undefined) delete (payload as any)[k];
  return `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
}

function make(opts: { users?: any[]; identities?: { googleSub: string; userId: string }[]; failUpdates?: boolean } = {}) {
  const users = opts.users ?? [];
  const identities = opts.identities ?? [];
  const consumed = new Set<string>();
  const writes: any[] = [];
  const text = (sql: any) => (sql.strings as string[]).join('?');
  const prisma: any = {
    $queryRaw: async (sql: any) => {
      const t = text(sql);
      if (t.includes('FROM google_identities WHERE "googleSub" = ? OR')) return identities.filter((i) => i.googleSub === sql.values[0] || i.userId === sql.values[1]);
      if (t.includes('FROM google_identities WHERE "googleSub"')) return identities.filter((i) => i.googleSub === sql.values[0]);
      if (t.includes('FROM google_identities WHERE "userId"')) return identities.filter((i) => i.userId === sql.values[0]);
      if (t.includes('INSERT INTO rate_limit_counters')) { const k = String(sql.values[0]); if (consumed.has(k)) return []; consumed.add(k); return [{ key: k }]; }
      return [];
    },
    $executeRaw: async (sql: any) => {
      if (text(sql).includes('INSERT INTO google_identities')) identities.push({ googleSub: sql.values[0], userId: sql.values[1] });
      return 1;
    },
    user: {
      findUnique: async ({ where }: any) => { const u = users.find((x) => x.id === where.id); return u ? { ...u } : null; },
      create: async ({ data }: any) => { const u = { id: `new-${users.length + 1}`, isActive: true, image: null, ...data }; users.push(u); return u; },
      // compare-and-set exactly like Prisma's updateMany with equality filters
      updateMany: async ({ where, data }: any) => {
        if (opts.failUpdates) throw new Error('db down');
        writes.push({ where, data });
        const u = users.find((x) => x.id === where.id && ('name' in where ? x.name === where.name : true) && ('image' in where ? (x.image ?? null) === where.image : true));
        if (!u) return { count: 0 };
        Object.assign(u, data);
        return { count: 1 };
      },
    },
  };
  prisma.$transaction = async (cb: any) => cb({ user: prisma.user, $executeRaw: prisma.$executeRaw });
  const auth: any = {
    findCustomerByEmail: async (e: string) => { const u = users.find((x) => x.email.toLowerCase() === e.toLowerCase()); return u ? { ...u } : null; },
    startCustomerSession: async (u: any) => ({ accessToken: 'a', refreshToken: 'r', user: { id: u.id, email: u.email, name: u.name, role: u.role, image: u.image } }),
    verifyCustomerPassword: async (e: string, p: string) => { const u = users.find((x) => x.email === e); if (!u || p !== 'right-password') throw new Error('401'); return { ...u }; },
  };
  const config: any = { getOrThrow: () => SECRET, get: (k: string) => (k === 'webAppUrl' ? 'https://shop.example.com' : undefined) };
  return { svc: new GoogleAuthService(prisma, config, auth), users, identities, writes };
}
const cookie = () => signToken(KEY, 'gstate', { state: 'ST', nonce: 'NONCE', verifier: 'V', returnTo: '/' }, 600);
const mockGoogle = (over: Record<string, unknown> = {}) => { (global as any).fetch = async () => ({ ok: true, status: 200, json: async () => ({ id_token: idToken(over) }) }); };
const login = (m: ReturnType<typeof make>) => m.svc.handleCallback({ code: 'c', state: 'ST' }, cookie());
const existing = (over: Record<string, unknown> = {}) => ({ id: 'u1', email: 'jane@example.com', name: 'Jane Own', image: null, role: 'CUSTOMER', isActive: true, passwordHash: 'x', ...over });
const linked = [{ googleSub: 'sub-1', userId: 'u1' }];
const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');

beforeEach(() => {
  process.env.GOOGLE_CLIENT_ID = 'client-1';
  process.env.GOOGLE_CLIENT_SECRET = 'secret-1';
  process.env.GOOGLE_REDIRECT_URI = 'https://api.example.com/v1/auth/google/callback';
});

describe('00E4 pure rules', () => {
  it('only https Google-CDN pictures are accepted; everything else is null', () => {
    expect(sanitizeGooglePicture(PIC)).toBe(PIC);
    for (const bad of [undefined, null, 5, '', '   ', 'http://lh3.googleusercontent.com/a', 'https://evil.example/a.png', 'https://googleusercontent.com.evil.example/a', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'https://u:p@lh3.googleusercontent.com/a', 'https://lh3.googleusercontent.com/' + 'a'.repeat(2100)]) {
      expect(sanitizeGooglePicture(bad as any)).toBeNull();
    }
  });
  it('extras: Google name only when present and usable (the e-mail fallback is not a Google name)', () => {
    expect(extractGoogleProfileExtras({ name: '  Jane   Doe ', picture: PIC })).toEqual({ name: 'Jane Doe', picture: PIC });
    expect(extractGoogleProfileExtras({})).toEqual({ name: null, picture: null });
    expect(extractGoogleProfileExtras({ name: ' ', picture: 'nope' })).toEqual({ name: null, picture: null });
    expect(extractGoogleProfileExtras(null)).toEqual({ name: null, picture: null });
  });
  it('plan: fills blanks only; never replaces a name, an uploaded image, or anything when Google has nothing', () => {
    const g = { name: 'G Name', picture: PIC };
    expect(planGoogleProfileSync({ name: '', image: null }, g)).toEqual({ name: 'G Name', image: PIC });
    expect(planGoogleProfileSync({ name: 'Own', image: null }, g)).toEqual({ image: PIC });
    expect(planGoogleProfileSync({ name: 'Own', image: UPLOADED }, g)).toEqual({});
    expect(planGoogleProfileSync({ name: 'Own', image: '/odd/local.png' }, g)).toEqual({});
    expect(planGoogleProfileSync({ name: '', image: null }, { name: null, picture: null })).toEqual({});
    expect(planGoogleProfileSync({ name: 'Own', image: PIC }, g)).toEqual({}); // unchanged picture: no write
    expect(planGoogleProfileSync({ name: 'Own', image: 'https://lh3.googleusercontent.com/old' }, g)).toEqual({ image: PIC }); // Google -> Google refresh
  });
});

describe('00E4 Google sign-in profile sync', () => {
  it('new Google customer: created with Google name and picture (external URL stored as-is)', async () => {
    mockGoogle();
    const m = make();
    const url = await login(m);
    expect(url).toContain('/account/google/callback?ticket=');
    expect(m.users).toHaveLength(1);
    expect(m.users[0]).toMatchObject({ email: 'jane@example.com', name: 'Jane Google', image: PIC, role: 'CUSTOMER' });
    expect(m.users[0]).not.toHaveProperty('phone');
  });

  it('Google profile sync leaves an existing customer phone unchanged', async () => {
    mockGoogle();
    const m = make({ users: [existing({ phone: '01712345678' })], identities: [...linked] });
    await login(m);
    expect(m.users[0].phone).toBe('01712345678');
    expect(m.writes.every((write) => !('phone' in write.data))).toBe(true);
  });

  it('new Google customer without name / picture: e-mail-derived name as before, image stays empty', async () => {
    mockGoogle({ name: undefined, picture: undefined });
    const m = make();
    await login(m);
    expect(m.users[0].name.trim()).toBe('jane');
    expect(m.users[0].image ?? null).toBeNull();
    mockGoogle({ picture: 'https://evil.example/track.png' });
    const m2 = make();
    await login(m2);
    expect(m2.users[0].image ?? null).toBeNull(); // unsafe picture ignored, login still succeeds
  });

  it('existing linked customer with missing image: image filled from Google; their own name is kept', async () => {
    mockGoogle();
    const m = make({ users: [existing()], identities: [...linked] });
    expect(await login(m)).toContain('/account/google/callback?ticket=');
    expect(m.users[0].image).toBe(PIC);
    expect(m.users[0].name).toBe('Jane Own');
  });

  it('existing linked customer with a blank name: name and image filled from Google', async () => {
    mockGoogle();
    const m = make({ users: [existing({ name: '  ' })], identities: [...linked] });
    await login(m);
    expect(m.users[0]).toMatchObject({ name: 'Jane Google', image: PIC });
  });

  it('a manually uploaded profile image (00E1/00E2) is NEVER overwritten by Google - no write at all', async () => {
    mockGoogle();
    const m = make({ users: [existing({ image: UPLOADED })], identities: [...linked] });
    await login(m);
    expect(m.users[0].image).toBe(UPLOADED);
    expect(m.writes).toHaveLength(0);
  });

  it('an upload that lands between the read and the write still wins (compare-and-set)', async () => {
    mockGoogle();
    const m = make({ users: [existing()], identities: [...linked] });
    const realFind = (m.svc as any).prisma.user.findUnique;
    (m.svc as any).prisma.user.findUnique = async (a: any) => { const u = await realFind(a); m.users[0].image = UPLOADED; return u; }; // stale read, then upload
    await login(m);
    expect(m.users[0].image).toBe(UPLOADED);
  });

  it('Google without name / picture: existing name and image are untouched, nothing written', async () => {
    mockGoogle({ name: undefined, picture: undefined });
    const m = make({ users: [existing({ image: UPLOADED })], identities: [...linked] });
    expect(await login(m)).toContain('/account/google/callback?ticket=');
    expect(m.users[0]).toMatchObject({ name: 'Jane Own', image: UPLOADED });
    expect(m.writes).toHaveLength(0);
  });

  it('a changed Google picture refreshes an earlier GOOGLE picture only', async () => {
    mockGoogle();
    const m = make({ users: [existing({ image: 'https://lh3.googleusercontent.com/old=s96' })], identities: [...linked] });
    await login(m);
    expect(m.users[0].image).toBe(PIC);
  });

  it('first-time link of an existing password account: still requires the password; then missing name/image are filled', async () => {
    mockGoogle();
    const m = make({ users: [existing({ image: null })] });
    const url = await login(m);
    expect(new URL(url).searchParams.get('google_error')).toBe('link_required');
    expect(m.users[0].image).toBeNull(); // nothing is synced before the password proof
    const ticket = new URL(url).searchParams.get('google_link')!;
    await expect(m.svc.linkWithPassword(ticket, 'wrong')).rejects.toThrow();
    expect(m.users[0].image).toBeNull();
    const session = await m.svc.linkWithPassword(ticket, 'right-password');
    expect(m.users[0]).toMatchObject({ name: 'Jane Own', image: PIC });
    expect(session.user).toMatchObject({ id: 'u1', email: 'jane@example.com', name: 'Jane Own', role: 'CUSTOMER' });
  });

  it('the profile sync never blocks sign-in: a database failure during sync still returns the normal ticket redirect', async () => {
    mockGoogle();
    const m = make({ users: [existing()], identities: [...linked], failUpdates: true });
    expect(await login(m)).toContain('/account/google/callback?ticket=');
  });

  it('security / linking behaviour unchanged: unverified e-mail, staff and disabled accounts still refused and nothing synced', async () => {
    mockGoogle({ email_verified: false });
    const a = make({ users: [existing()], identities: [...linked] });
    expect(new URL(await login(a)).searchParams.get('google_error')).toBe('email_unverified');
    mockGoogle();
    const b = make({ users: [existing({ role: 'ADMIN' })], identities: [...linked] });
    expect(new URL(await login(b)).searchParams.get('google_error')).toBe('account_not_eligible');
    const c = make({ users: [existing({ isActive: false })], identities: [...linked] });
    expect(new URL(await login(c)).searchParams.get('google_error')).toBe('account_disabled');
    expect(a.users[0].image).toBeNull();
    expect(b.users[0].image).toBeNull();
    expect(c.users[0].image).toBeNull();
  });

  it('Google images stay external: no download / re-upload code is involved', () => {
    const files = ['google-auth.service.ts', 'google-profile-sync.util.ts'].map((f) => src(`src/modules/auth/google/${f}`).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')).join('\n'); // comments ignored
    expect(/cloudinary|uploadImage|upload_stream/i.test(files)).toBe(false);
    // Google login exchanges only the authorization code; it never calls the People API.
    expect((files.match(/\bfetch\(/g) || []).length).toBe(1);
    expect(files).toContain('fetch(GOOGLE_TOKEN_URL');
    expect(files).not.toMatch(/people\.googleapis\.com|GOOGLE_PHONE_SCOPE_ENABLED/);
  });
});

describe('00E4 email/password login unaffected', () => {
  it('auth.service / auth.controller / the schema are not touched by the sync and the password flows never use it', () => {
    const auth = src('src/modules/auth/auth.service.ts');
    const ctl = src('src/modules/auth/auth.controller.ts');
    expect(/google-profile-sync|planGoogleProfileSync|syncProfile/.test(auth + ctl)).toBe(false);
    const login = auth.slice(auth.indexOf('async login('), auth.indexOf('async startCustomerSession'));
    expect(/\bimage\b|googleProfile/i.test(login)).toBe(false);
    // the only callers of the sync are the two Google paths (linked sign-in, link-with-password)
    const g = src('src/modules/auth/google/google-auth.service.ts');
    expect((g.match(/this\.syncProfile\(/g) || []).length).toBe(2);
  });
  it('no new migration or schema field was added for this phase', () => {
    const schema = src('prisma/schema.prisma');
    expect((schema.match(/^\s+image\s+String\?/gm) || []).length).toBeGreaterThan(0);
    expect(/googlePicture|googleName|googleImage/.test(schema)).toBe(false);
  });
});
