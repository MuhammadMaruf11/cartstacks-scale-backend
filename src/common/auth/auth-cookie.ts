import { UnauthorizedException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';

export type AuthContext = 'admin' | 'customer';
export type CookieSameSite = 'strict' | 'lax' | 'none';
export type AuthCookieConfig = {
  mode: 'legacy' | 'cookie';
  secure: boolean;
  sameSite: CookieSameSite;
  domain?: string;
  accessMaxAgeMs: number;
  refreshMaxAgeMs: number;
};

export function authCookieConfig(config: ConfigService): AuthCookieConfig {
  const mode = config.get<string>('auth.cookieMode') || 'cookie';
  const sameSite = config.get<CookieSameSite>('auth.cookieSameSite') || 'lax';
  if ((mode !== 'legacy' && mode !== 'cookie') || !['strict', 'lax', 'none'].includes(sameSite)) {
    throw new Error('Invalid authentication cookie configuration');
  }
  return {
    mode,
    secure: config.get<boolean>('auth.cookieSecure') ?? config.get<string>('env') === 'production',
    sameSite,
    domain: config.get<string>('auth.cookieDomain') || undefined,
    accessMaxAgeMs: config.get<number>('auth.accessCookieMaxAgeMs') ?? durationMs(config.get<string>('jwt.accessExpiresIn') || '15m'),
    refreshMaxAgeMs: config.get<number>('auth.refreshCookieMaxAgeMs') ?? durationMs(config.get<string>('jwt.refreshExpiresIn') || '7d'),
  };
}

export const AUTH_COOKIE_NAMES: Record<AuthContext, { access: string; refresh: string }> = {
  admin: { access: 'bikubuy_admin_access', refresh: 'bikubuy_admin_refresh' },
  customer: { access: 'bikubuy_customer_access', refresh: 'bikubuy_customer_refresh' },
};
export const AUTH_COOKIE_PATH = '/';
export const AUTH_REFRESH_COOKIE_PATH = '/v1/auth';
export const CSRF_COOKIE_NAME = 'bikubuy_csrf';
export const CSRF_HEADER_NAME = 'x-csrf-token';

export function durationMs(value: string): number {
  const m = /^(\d+)\s?(s|m|h|d)$/.exec(value);
  if (!m) throw new Error('Invalid configured authentication duration');
  const unit: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const result = Number(m[1]) * unit[m[2]];
  if (!Number.isSafeInteger(result) || result <= 0) throw new Error('Invalid configured authentication duration');
  return result;
}

export function cookieOptions(config: AuthCookieConfig, path: string, maxAge: number) {
  return {
    httpOnly: true,
    secure: config.secure,
    sameSite: config.sameSite,
    path,
    ...(config.domain ? { domain: config.domain } : {}),
    maxAge,
  } as const;
}

export function setAuthCookies(res: Response, config: AuthCookieConfig, context: AuthContext, session: { accessToken: string; refreshToken: string }) {
  const names = AUTH_COOKIE_NAMES[context];
  res.cookie(names.access, session.accessToken, cookieOptions(config, AUTH_COOKIE_PATH, config.accessMaxAgeMs));
  res.cookie(names.refresh, session.refreshToken, cookieOptions(config, AUTH_REFRESH_COOKIE_PATH, config.refreshMaxAgeMs));
}

export function clearAuthCookies(res: Response, config: AuthCookieConfig, context?: AuthContext) {
  const contexts: AuthContext[] = context ? [context] : ['admin', 'customer'];
  for (const c of contexts) {
    const names = AUTH_COOKIE_NAMES[c];
    const base = { secure: config.secure, sameSite: config.sameSite, ...(config.domain ? { domain: config.domain } : {}) };
    res.clearCookie(names.access, { ...base, path: AUTH_COOKIE_PATH });
    res.clearCookie(names.refresh, { ...base, path: AUTH_REFRESH_COOKIE_PATH });
  }
}

export function requestAuthContext(req: Request, required = false): AuthContext | undefined {
  const header = req.get('x-auth-context');
  if (header === 'admin' || header === 'customer') return header;
  if (header) throw new UnauthorizedException('Invalid authentication context');
  const cookies = req.cookies as Record<string, string> | undefined;
  const found = (['admin', 'customer'] as const).filter((c) => cookies?.[AUTH_COOKIE_NAMES[c].refresh]);
  if (found.length === 1) return found[0];
  if (required || found.length > 1) throw new UnauthorizedException('Authentication context is required');
  return undefined;
}

export function refreshTokenFromRequest(req: Request, config: AuthCookieConfig): string {
  if (config.mode === 'cookie') {
    const context = requestAuthContext(req, true)!;
    const token = (req.cookies as Record<string, string> | undefined)?.[AUTH_COOKIE_NAMES[context].refresh];
    if (!token) throw new UnauthorizedException('AUTH_SESSION_MISSING');
    return token;
  }
  const bodyToken = (req.body as { refreshToken?: unknown } | undefined)?.refreshToken;
  if (typeof bodyToken !== 'string' || !bodyToken) throw new UnauthorizedException('Invalid or expired refresh token');
  return bodyToken;
}

export function extractAccessToken(req: Request, mode: 'legacy' | 'cookie'): string | null {
  if (mode === 'legacy') {
    const header = req.get('authorization');
    const bearer = header?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (bearer) return bearer;
  }
  const cookies = req.cookies as Record<string, string> | undefined;
  const contextHeader = req.get('x-auth-context');
  if (contextHeader === 'admin' || contextHeader === 'customer') {
    return cookies?.[AUTH_COOKIE_NAMES[contextHeader].access] ?? null;
  }
  if (contextHeader) return null;
  const found = (['admin', 'customer'] as const).filter((c) => cookies?.[AUTH_COOKIE_NAMES[c].access]);
  return found.length === 1 ? cookies![AUTH_COOKIE_NAMES[found[0]].access] : null;
}

export function setCsrfCookie(res: Response, config: AuthCookieConfig, token: string) {
  res.cookie(CSRF_COOKIE_NAME, token, {
    httpOnly: false,
    secure: config.secure,
    sameSite: config.sameSite,
    path: '/',
    ...(config.domain ? { domain: config.domain } : {}),
    maxAge: Math.min(config.refreshMaxAgeMs, 12 * 60 * 60 * 1000),
  });
}
