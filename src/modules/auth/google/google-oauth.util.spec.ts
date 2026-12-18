import {
  buildAuthUrl,
  checkIdTokenClaims,
  decodeJwtPayload,
  deriveKey,
  newPkce,
  safeReturnTo,
  signToken,
  verifyToken,
} from './google-oauth.util';

const key = deriveKey('x'.repeat(32));
const NOW = 1_800_000_000_000;
const claims = (over: Record<string, unknown> = {}) => ({
  iss: 'https://accounts.google.com',
  aud: 'client-1',
  exp: NOW / 1000 + 600,
  nonce: 'n1',
  sub: '1234567890',
  email: 'Jane@Example.com',
  email_verified: true,
  name: 'Jane Doe',
  ...over,
});
const check = (over: Record<string, unknown> = {}) => checkIdTokenClaims(claims(over), { clientId: 'client-1', nonce: 'n1', now: NOW });

describe('signed state / ticket tokens', () => {
  it('round-trips and is bound to its purpose', () => {
    const t = signToken(key, 'gstate', { a: 1 }, 60, NOW);
    expect(verifyToken(key, 'gstate', t, NOW)).toMatchObject({ a: 1 });
    expect(verifyToken(key, 'gticket', t, NOW)).toBeNull();
  });
  it('rejects expired, tampered, wrong-key and malformed tokens', () => {
    const t = signToken(key, 'gstate', { a: 1 }, 60, NOW);
    expect(verifyToken(key, 'gstate', t, NOW + 61_000)).toBeNull();
    const [body, mac] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ a: 2, p: 'gstate', exp: NOW / 1000 + 60 })).toString('base64url');
    expect(verifyToken(key, 'gstate', `${forged}.${mac}`, NOW)).toBeNull();
    expect(verifyToken(deriveKey('y'.repeat(32)), 'gstate', t, NOW)).toBeNull();
    expect(verifyToken(key, 'gstate', `${body}.${mac}.x`, NOW)).toBeNull();
    expect(verifyToken(key, 'gstate', '', NOW)).toBeNull();
    expect(verifyToken(key, 'gstate', undefined, NOW)).toBeNull();
  });
});

describe('safeReturnTo (no open redirect)', () => {
  it('accepts same-site paths only', () => {
    expect(safeReturnTo('/checkout?x=1')).toBe('/checkout?x=1');
    for (const bad of ['https://evil.com', '//evil.com', '/\\evil.com', 'javascript:alert(1)', '/a\nb', undefined, 42, '']) {
      expect(safeReturnTo(bad)).toBe('/account');
    }
  });
});

describe('checkIdTokenClaims', () => {
  it('accepts a valid token and lower-cases the e-mail', () => {
    expect(check()).toEqual({ ok: true, profile: { sub: '1234567890', email: 'jane@example.com', name: 'Jane Doe' } });
  });
  it('rejects wrong audience, issuer, expiry, nonce and missing subject', () => {
    expect(check({ aud: 'other' })).toEqual({ ok: false, code: 'invalid_token' });
    expect(check({ iss: 'https://evil.example' })).toEqual({ ok: false, code: 'invalid_token' });
    expect(check({ exp: NOW / 1000 - 1 })).toEqual({ ok: false, code: 'invalid_token' });
    expect(check({ nonce: 'other' })).toEqual({ ok: false, code: 'invalid_token' });
    expect(check({ nonce: undefined })).toEqual({ ok: false, code: 'invalid_token' });
    expect(check({ sub: '' })).toEqual({ ok: false, code: 'invalid_token' });
    expect(checkIdTokenClaims(null, { clientId: 'client-1', nonce: 'n1', now: NOW })).toEqual({ ok: false, code: 'invalid_token' });
  });
  it('an UNVERIFIED Google e-mail is never usable (account-takeover guard)', () => {
    expect(check({ email_verified: false })).toEqual({ ok: false, code: 'email_unverified' });
    expect(check({ email_verified: undefined })).toEqual({ ok: false, code: 'email_unverified' });
  });
  it('accepts the bare issuer form and an audience array', () => {
    expect(check({ iss: 'accounts.google.com', aud: ['x', 'client-1'] }).ok).toBe(true);
  });
});

describe('buildAuthUrl / pkce / decode', () => {
  it('carries state, nonce and an S256 challenge, and never a client secret', () => {
    const { challenge } = newPkce();
    const u = new URL(buildAuthUrl({ clientId: 'c', redirectUri: 'https://api.example.com/v1/auth/google/callback', state: 's', nonce: 'n', challenge }));
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(u.searchParams.get('client_id')).toBe('c');
    expect(u.searchParams.get('redirect_uri')).toBe('https://api.example.com/v1/auth/google/callback');
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('state')).toBe('s');
    expect(u.searchParams.get('nonce')).toBe('n');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('scope')).toBe('openid email profile');
    expect(u.searchParams.get('prompt')).toBe('select_account');
    expect(u.search).not.toMatch(/secret/i);
  });

  it('decodeJwtPayload tolerates garbage', () => {
    expect(decodeJwtPayload('a.b')).toBeNull();
    expect(decodeJwtPayload('a.!!!.c')).toBeNull();
    const p = Buffer.from(JSON.stringify({ sub: '1' })).toString('base64url');
    expect(decodeJwtPayload(`h.${p}.s`)).toEqual({ sub: '1' });
  });
});
