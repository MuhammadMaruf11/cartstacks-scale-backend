import * as crypto from 'crypto';
import type { Request } from 'express';
import { AUTH_COOKIE_NAMES, CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from './auth-cookie';

export function requestOrigin(req: Request): string | null {
  const raw = req.get('origin') ?? req.get('referer');
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

export function isTrustedOrigin(req: Request, trustedOrigins: string[]): boolean {
  const origin = requestOrigin(req);
  return !!origin && trustedOrigins.some((allowed) => {
    try { return new URL(allowed).origin === origin; } catch { return false; }
  });
}

export function requiresCsrf(req: Request, cookieMode = true): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  const cookies = req.cookies as Record<string, string> | undefined;
  const hasAuthCookie = Object.values(AUTH_COOKIE_NAMES).some((n) => cookies?.[n.access] || cookies?.[n.refresh]);
  if (hasAuthCookie && (cookieMode || !req.get('authorization'))) return true;
  if (cookieMode && cookies?.[CSRF_COOKIE_NAME]) return true;
  // Login/session issuance and refresh/revocation endpoints are guarded too, including before a session exists.
  return cookieMode && /^\/v\d+\/auth\/(?:login|admin\/login|register|refresh|logout|google\/(?:exchange|link))\/?$/.test(req.path);
}

export function csrfTokenMatches(req: Request, secret: string): boolean {
  const cookies = req.cookies as Record<string, string> | undefined;
  const cookie = cookies?.[CSRF_COOKIE_NAME];
  const header = req.get(CSRF_HEADER_NAME);
  if (!cookie || !header || cookie.length > 256 || header.length > 256) return false;
  const a = Buffer.from(cookie);
  const b = Buffer.from(header);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  return isValidCsrfToken(cookie, secret);
}

export function isValidCsrfToken(token: string | undefined, secret: string): token is string {
  if (!token || token.length > 256) return false;
  const [nonce, signature, extra] = token.split('.');
  if (!nonce || !signature || extra !== undefined) return false;
  const expected = csrfSignature(secret, nonce);
  const actualBytes = Buffer.from(signature);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && crypto.timingSafeEqual(actualBytes, expectedBytes);
}

export function createCsrfToken(secret: string): string {
  const nonce = crypto.randomBytes(32).toString('base64url');
  return `${nonce}.${csrfSignature(secret, nonce)}`;
}

function csrfSignature(secret: string, nonce: string): string {
  const key = crypto.createHmac('sha256', secret).update('bikubuy/csrf/v1').digest();
  return crypto.createHmac('sha256', key).update(nonce).digest('base64url');
}
