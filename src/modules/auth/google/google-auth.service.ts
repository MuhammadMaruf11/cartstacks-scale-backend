import {
  ConflictException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, Role } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthService } from '../auth.service';
import {
  GOOGLE_TOKEN_URL,
  buildAuthUrl,
  checkIdTokenClaims,
  decodeJwtPayload,
  deriveKey,
  newPkce,
  randomToken,
  safeEqual,
  safeReturnTo,
  signToken,
  verifyToken,
} from './google-oauth.util';
import {
  extractGoogleProfileExtras,
  planGoogleProfileSync,
  type GoogleProfileExtras,
} from './google-profile-sync.util';

export const GOOGLE_STATE_COOKIE = 'bk_g_oauth';
const STATE_TTL_SEC = 600;
const TICKET_TTL_SEC = 60;
const LINK_TTL_SEC = 600;

export type GoogleErrorCode =
  | 'not_configured'
  | 'cancelled'
  | 'invalid_state'
  | 'exchange_failed'
  | 'invalid_token'
  | 'email_unverified'
  | 'account_disabled'
  | 'account_not_eligible'
  | 'server_error';

type GoogleTokens = Record<string, unknown>;

/**
 * Google login for CUSTOMERS, reusing the existing session (AuthService.issueTokens via startCustomerSession).
 *
 * Flow: /start (signed, cookie-bound state + nonce + PKCE) -> Google -> /callback (all checks, never throws, always a
 * redirect to the storefront) -> storefront page POSTs the one-time `ticket` to /exchange -> normal access/refresh tokens.
 * No Bikubuy token ever appears in a URL.
 *
 * ACCOUNT LINKING RULES (account-takeover safety):
 *  - Identity key is Google's `sub`, never the e-mail. A linked `sub` signs in to its user directly.
 *  - Google must report email_verified=true, else nothing happens.
 *  - No account for that e-mail -> a CUSTOMER account is created (random unusable password; password reset still works).
 *  - An account already exists for that e-mail: it is NEVER linked automatically, because password-registered Bikubuy
 *    accounts do not verify their e-mail (someone could have pre-registered a victim's address). The visitor must also
 *    prove the account password (POST /auth/google/link) once; afterwards the Google link is permanent.
 *  - Admin/staff accounts and deactivated accounts are never signed in or linked through Google.
 */
@Injectable()
export class GoogleAuthService {
  private readonly logger = new Logger(GoogleAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly auth: AuthService,
  ) {}

  private cfg() {
    const clientId = (process.env.GOOGLE_CLIENT_ID ?? '').trim();
    const clientSecret = (process.env.GOOGLE_CLIENT_SECRET ?? '').trim();
    const redirectUri = (process.env.GOOGLE_REDIRECT_URI ?? '').trim();
    return {
      clientId,
      clientSecret,
      redirectUri,
      ok: !!(clientId && clientSecret && /^https?:\/\//.test(redirectUri)),
    };
  }

  isConfigured(): boolean {
    return this.cfg().ok;
  }

  private key(): string {
    return deriveKey(this.config.getOrThrow<string>('JWT_ACCESS_SECRET'));
  }

  private web(): string {
    return (
      this.config.get<string>('webAppUrl') || 'http://localhost:3000'
    ).replace(/\/+$/, '');
  }

  private failUrl(
    code: GoogleErrorCode | 'link_required',
    extra: Record<string, string> = {},
  ): string {
    const q = new URLSearchParams({ google_error: code, ...extra });
    return `${this.web()}/account/login?${q.toString()}`;
  }

  /** Step 1. Returns the Google URL and the signed state cookie value, or a storefront error URL when not configured. */
  start(returnTo: unknown): { redirectUrl: string; cookie?: string } {
    const c = this.cfg();
    if (!c.ok) {
      this.logger.warn(
        'google_login.not_configured: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REDIRECT_URI are not all set',
      );
      return { redirectUrl: this.failUrl('not_configured') };
    }
    const state = randomToken();
    const nonce = randomToken();
    const { verifier, challenge } = newPkce();
    const cookie = signToken(
      this.key(),
      'gstate',
      { state, nonce, verifier, returnTo: safeReturnTo(returnTo) },
      STATE_TTL_SEC,
    );
    return {
      redirectUrl: buildAuthUrl({
        clientId: c.clientId,
        redirectUri: c.redirectUri,
        state,
        nonce,
        challenge,
      }),
      cookie,
    };
  }

  /** Step 2. NEVER throws: every outcome is a storefront redirect URL. */
  async handleCallback(
    q: { code?: string; state?: string; error?: string },
    cookie: string | undefined,
  ): Promise<string> {
    try {
      const c = this.cfg();
      if (!c.ok) return this.failUrl('not_configured');
      if (q.error)
        return this.failUrl(
          q.error === 'access_denied' ? 'cancelled' : 'exchange_failed',
        );
      const st = verifyToken<{
        state: string;
        nonce: string;
        verifier: string;
        returnTo: string;
      }>(this.key(), 'gstate', cookie);
      if (
        !st ||
        typeof q.state !== 'string' ||
        !safeEqual(q.state, st.state) ||
        typeof q.code !== 'string' ||
        !q.code
      ) {
        return this.failUrl('invalid_state');
      }

      const claims = await this.exchangeCode(c, q.code, st.verifier);
      if (!claims) return this.failUrl('exchange_failed');
      const checked = checkIdTokenClaims(claims, {
        clientId: c.clientId,
        nonce: st.nonce,
      });
      if (!checked.ok) return this.failUrl(checked.code);
      const { sub, email, name } = checked.profile;
      const extras = extractGoogleProfileExtras(claims); // 00E4: Google's own name / picture (null when absent)

      // 1) already linked: sign that user in
      const linked = await this.prisma.$queryRaw<{ userId: string }[]>(
        Prisma.sql`SELECT "userId" FROM google_identities WHERE "googleSub" = ${sub}`,
      );
      if (linked.length) {
        const user = await this.prisma.user.findUnique({
          where: { id: linked[0].userId },
        });
        if (!user || !user.isActive) return this.failUrl('account_disabled');
        if (user.role !== Role.CUSTOMER)
          return this.failUrl('account_not_eligible');
        await this.prisma.$executeRaw(
          Prisma.sql`UPDATE google_identities SET "lastLoginAt" = now() WHERE "googleSub" = ${sub}`,
        );
        await this.syncProfile(user, extras);
        return this.successUrl(user.id, st.returnTo);
      }

      // 2) e-mail already has an account
      const existing = await this.auth.findCustomerByEmail(email);
      if (existing) {
        if (!existing.isActive) return this.failUrl('account_disabled');
        if (existing.role !== Role.CUSTOMER)
          return this.failUrl('account_not_eligible');
        const other = await this.prisma.$queryRaw<{ googleSub: string }[]>(
          Prisma.sql`SELECT "googleSub" FROM google_identities WHERE "userId" = ${existing.id}`,
        );
        if (other.length) return this.failUrl('account_not_eligible'); // that account is tied to a different Google account
        const ticket = signToken(
          this.key(),
          'glink',
          {
            sub,
            email,
            gn: extras.name,
            gp: extras.picture,
            jti: randomToken(12),
            returnTo: st.returnTo,
          },
          LINK_TTL_SEC,
        );
        return this.failUrl('link_required', { google_link: ticket });
      }

      // 3) brand-new customer
      const userId = await this.createCustomer(
        sub,
        email,
        extras.name ?? name,
        extras.picture,
      );
      if (!userId) return this.failUrl('server_error');
      return this.successUrl(userId, st.returnTo);
    } catch (err) {
      this.logger.error(
        `google_login.callback_failed: ${err instanceof Error ? err.message.replace(/\s+/g, ' ').slice(0, 160) : 'unknown'}`,
      );
      return this.failUrl('server_error');
    }
  }

  private successUrl(userId: string, returnTo: string): string {
    const ticket = signToken(
      this.key(),
      'gticket',
      { uid: userId, jti: randomToken(12), returnTo: safeReturnTo(returnTo) },
      TICKET_TTL_SEC,
    );
    return `${this.web()}/account/google/callback?${new URLSearchParams({ ticket }).toString()}`;
  }

  private async exchangeCode(
    c: { clientId: string; clientSecret: string; redirectUri: string },
    code: string,
    verifier: string,
  ): Promise<GoogleTokens | null> {
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: c.clientId,
        client_secret: c.clientSecret,
        redirect_uri: c.redirectUri,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      this.logger.warn(
        `google_login.token_exchange_failed status=${res.status}`,
      ); // status only: never the body, code or secret
      return null;
    }
    const body = (await res.json()) as { id_token?: string };
    return body.id_token ? decodeJwtPayload(body.id_token) : null;
  }

  private async createCustomer(
    sub: string,
    email: string,
    name: string,
    image: string | null = null,
  ): Promise<string | null> {
    const passwordHash = await bcrypt.hash(randomToken(32), 12); // unusable: nobody knows it; forgot-password can set one
    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            name,
            email,
            passwordHash,
            role: Role.CUSTOMER,
            lastLoginAt: new Date(),
            ...(image ? { image } : {}),
          },
        });
        await tx.$executeRaw(
          Prisma.sql`INSERT INTO google_identities ("googleSub", "userId", email, "lastLoginAt") VALUES (${sub}, ${user.id}, ${email}, now())`,
        );
        return user.id;
      });
    } catch (err) {
      // A concurrent sign-in created the same user / identity first: surface a retryable error, never a duplicate.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      )
        return null;
      throw err;
    }
  }

  /** One-time use of a signed ticket id; backed by the existing PostgreSQL counter table (no Redis, no new table). */
  private async consume(kind: string, jti: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ key: string }[]>(Prisma.sql`
      INSERT INTO rate_limit_counters ("key", hits, "expiresAt") VALUES (${`g${kind}:${jti}`}, 1, now() + interval '15 minutes')
      ON CONFLICT ("key") DO NOTHING RETURNING "key"`);
    return rows.length > 0;
  }

  /** Step 3: storefront redeems the one-time ticket for the normal Bikubuy session. */
  async exchangeTicket(ticket: string) {
    const t = verifyToken<{ uid: string; jti: string; returnTo: string }>(
      this.key(),
      'gticket',
      ticket,
    );
    if (!t || !(await this.consume('t', t.jti)))
      throw new UnauthorizedException(
        'This Google sign-in link is invalid or has expired',
      );
    const user = await this.prisma.user.findUnique({ where: { id: t.uid } });
    if (!user)
      throw new UnauthorizedException(
        'This Google sign-in link is invalid or has expired',
      );
    const session = await this.auth.startCustomerSession(user);
    return { ...session, returnTo: safeReturnTo(t.returnTo) };
  }

  /** Links Google to an EXISTING account after the visitor proves its password. */
  async linkWithPassword(ticket: string, password: string) {
    const t = verifyToken<{
      sub: string;
      email: string;
      gn?: string | null;
      gp?: string | null;
      jti: string;
      returnTo: string;
    }>(this.key(), 'glink', ticket);
    if (!t)
      throw new UnauthorizedException(
        'This Google link request is invalid or has expired',
      );
    const user = await this.auth.verifyCustomerPassword(t.email, password); // throws the generic 401 on a wrong password
    const taken = await this.prisma.$queryRaw<{ userId: string }[]>(
      Prisma.sql`SELECT "userId" FROM google_identities WHERE "googleSub" = ${t.sub} OR "userId" = ${user.id}`,
    );
    if (taken.length)
      throw new ConflictException(
        'This account or Google account is already linked',
      );
    if (!(await this.consume('l', t.jti)))
      throw new UnauthorizedException(
        'This Google link request is invalid or has expired',
      );
    try {
      await this.prisma.$executeRaw(
        Prisma.sql`INSERT INTO google_identities ("googleSub", "userId", email, "lastLoginAt") VALUES (${t.sub}, ${user.id}, ${t.email}, now())`,
      );
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      )
        throw new ConflictException(
          'This account or Google account is already linked',
        );
      throw err;
    }
    // 00E4: fill missing name / image from the Google account that was just linked (the ticket is signed, so these are Google's values)
    await this.syncProfile(user, { name: t.gn ?? null, picture: t.gp ?? null });
    const fresh =
      (await this.prisma.user.findUnique({ where: { id: user.id } })) ?? user;
    const session = await this.auth.startCustomerSession(fresh);
    return { ...session, returnTo: safeReturnTo(t.returnTo) };
  }

  /**
   * 00E4: fills a customer's MISSING name / image from Google. Best effort: a failure here never blocks the sign-in. Each field
   * is a compare-and-set against the value that was read, so a name/image changed (e.g. an upload) in the meantime is never
   * overwritten. Google's picture URL is stored as-is (external); nothing is downloaded or re-uploaded.
   */
  private async syncProfile(
    user: { id: string; name?: string | null; image?: string | null },
    g: GoogleProfileExtras,
  ): Promise<void> {
    try {
      const plan = planGoogleProfileSync(user, g);
      if (plan.name) {
        await this.prisma.user.updateMany({
          where: { id: user.id, name: user.name ?? '' },
          data: { name: plan.name },
        });
      }
      if (plan.image) {
        await this.prisma.user.updateMany({
          where: { id: user.id, image: user.image ?? null },
          data: { image: plan.image },
        });
      }
    } catch (err) {
      this.logger.warn(
        `google_login.profile_sync_failed: ${err instanceof Error ? err.message.replace(/\s+/g, ' ').slice(0, 120) : 'unknown'}`,
      );
    }
  }
}
