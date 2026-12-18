import * as crypto from 'crypto';

// Pure helpers for the Google authorization-code flow. No I/O, no Nest imports, so they are unit-testable alone.

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** Domain-separated HMAC key derived from the existing JWT secret (no new secret to manage). */
export function deriveKey(jwtSecret: string): string {
  return crypto.createHash('sha256').update(`bikubuy-google-oauth-v1:${jwtSecret}`).digest('hex');
}

/** Signed, expiring, purpose-bound token: `<payload>.<hmac>`. Tokens of one purpose never verify as another. */
export function signToken(key: string, purpose: string, payload: Record<string, unknown>, ttlSec: number, now = Date.now()): string {
  const body = b64u(JSON.stringify({ ...payload, p: purpose, exp: Math.floor(now / 1000) + ttlSec }));
  const mac = crypto.createHmac('sha256', key).update(body).digest('base64url');
  return `${body}.${mac}`;
}

export function verifyToken<T extends Record<string, unknown>>(key: string, purpose: string, token: string | undefined | null, now = Date.now()): T | null {
  if (!token || typeof token !== 'string') return null;
  const [body, mac, extra] = token.split('.');
  if (!body || !mac || extra !== undefined) return null;
  const expected = crypto.createHmac('sha256', key).update(body).digest();
  let given: Buffer;
  try {
    given = Buffer.from(mac, 'base64url');
  } catch {
    return null;
  }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T & { p?: string; exp?: number };
    if (data.p !== purpose || typeof data.exp !== 'number' || data.exp * 1000 <= now) return null;
    return data;
  } catch {
    return null;
  }
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function newPkce() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

export const randomToken = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');

export const BASE_SCOPE = 'openid email profile';

export function buildAuthUrl(p: { clientId: string; redirectUri: string; state: string; nonce: string; challenge: string }): string {
  const q = new URLSearchParams({
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    response_type: 'code',
    scope: BASE_SCOPE,
    state: p.state,
    nonce: p.nonce,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  return `${GOOGLE_AUTH_URL}?${q.toString()}`;
}

/** Same-site relative paths only (no open redirect): single leading "/", no "//", no "/\", no control characters. */
export function safeReturnTo(raw: unknown, fallback = '/account'): string {
  if (typeof raw !== 'string') return fallback;
  const v = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (!v.startsWith('/') || v.startsWith('//') || v.startsWith('/\\') || /[\u0000-\u001f\u007f]/.test(v) || v.length > 300) return fallback;
  return v;
}

export function decodeJwtPayload(idToken: string): Record<string, unknown> | null {
  const parts = (idToken ?? '').split('.');
  if (parts.length !== 3) return null;
  try {
    const v = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export type IdTokenResult =
  | { ok: true; profile: { sub: string; email: string; name: string } }
  | { ok: false; code: 'invalid_token' | 'email_unverified' };

/**
 * Claim checks for an id_token received DIRECTLY from Google's token endpoint over TLS with the client secret (Google's
 * documented case where signature verification may be skipped): issuer, audience, expiry, nonce, stable subject and a
 * Google-VERIFIED e-mail. An unverified e-mail is never usable for sign-in or linking.
 */
export function checkIdTokenClaims(claims: Record<string, unknown> | null, o: { clientId: string; nonce: string; now?: number }): IdTokenResult {
  const now = o.now ?? Date.now();
  if (!claims) return { ok: false, code: 'invalid_token' };
  const aud = claims.aud;
  const audOk = Array.isArray(aud) ? aud.includes(o.clientId) : aud === o.clientId;
  if (!ISSUERS.includes(String(claims.iss)) || !audOk) return { ok: false, code: 'invalid_token' };
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= now) return { ok: false, code: 'invalid_token' };
  if (typeof claims.nonce !== 'string' || !safeEqual(claims.nonce, o.nonce)) return { ok: false, code: 'invalid_token' };
  if (typeof claims.sub !== 'string' || !claims.sub || typeof claims.email !== 'string' || !claims.email.includes('@')) return { ok: false, code: 'invalid_token' };
  const verified = claims.email_verified === true || claims.email_verified === 'true';
  if (!verified) return { ok: false, code: 'email_unverified' };
  const email = claims.email.trim().toLowerCase();
  const rawName = typeof claims.name === 'string' ? claims.name.trim() : '';
  const name = (rawName || email.split('@')[0]).slice(0, 100).padEnd(2, ' ');
  return { ok: true, profile: { sub: claims.sub, email, name } };
}
