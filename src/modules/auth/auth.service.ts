import { Injectable, Logger, OnModuleInit, UnauthorizedException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { EmailService } from '../email/email.service';
import { escapeHtml } from '../../common/utils/html-escape.util';
import { durationMs } from '../../common/auth/auth-cookie';
import { StringValue } from 'ms';

const SALT_ROUNDS = 12;
const ADMIN_AUTH_ROLES = [Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF] as const;

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);
  private dummyHash?: Promise<string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly email: EmailService,
  ) {}

  // P6.1: operator-facing check at startup. Never logs credentials or tokens.
  // Skipped under test. SMTP is verified with a real handshake, asynchronously,
  // so a slow/unreachable mail server cannot delay or fail application boot.
  onModuleInit() {
    if (this.config.get<string>('env') === 'test') return;

    const base = this.getResetBaseUrl();
    this.logger.log(`Password reset links will point to ${base}/account/reset-password?token=<token>`);
    if (this.config.get<string>('env') === 'production' && (!/^https:\/\//.test(base) || /localhost|127\.0\.0\.1/.test(base))) {
      this.logger.warn(
        `WEB_APP_URL resolves to "${base}", which is not a public https URL — reset links sent to customers would not work. Set WEB_APP_URL to the storefront's public https origin.`,
      );
    }

    if (!this.email.isConfigured()) {
      this.logger.warn(
        'password_reset.email_service_unavailable: SMTP_HOST is not set — password-reset emails CANNOT be sent. Customers will not receive reset links until SMTP_* is configured.',
      );
      return;
    }
    const user = this.config.get<string>('smtp.user') ?? '';
    const pass = this.config.get<string>('smtp.password') ?? '';
    if (!user || !pass || /your-smtp|example\.com/i.test(`${user} ${pass}`)) {
      this.logger.warn(
        'SMTP_USER/SMTP_PASSWORD look unset or still contain .env.example placeholders — sending will probably fail.',
      );
    }
    void this.email.verifyConnection().then((r) => {
      if (r.ok) this.logger.log('SMTP connection verified (password-reset emails can be sent).');
      else this.logger.error(`password_reset.email_service_unavailable: SMTP connection check failed (code=${r.code}). Reset emails will fail until this is fixed.`);
    });
  }

  private getResetBaseUrl(): string {
    return (this.config.get<string>('webAppUrl') || 'http://localhost:3000').replace(/\/+$/, '');
  }

  // P6: emails were matched case-sensitively, so "A@x.com" and "a@x.com"
  // were two different accounts and a customer typing their address with a
  // different capitalisation could not log in. Lookups are now
  // case-insensitive (existing mixed-case rows keep working) and new
  // accounts are stored lower-cased. Oldest row wins if legacy duplicates exist.
  private findUserByEmail(email: string) {
    return this.prisma.user.findFirst({
      where: { email: { equals: email.trim(), mode: 'insensitive' } },
      orderBy: { createdAt: 'asc' },
    });
  }

  // P6: unknown-email logins returned immediately while known ones paid for a
  // bcrypt compare, leaking which emails are registered via response time.
  private async burnPasswordCheck(password: string) {
    this.dummyHash ??= bcrypt.hash('timing-equaliser', SALT_ROUNDS);
    await bcrypt.compare(password, await this.dummyHash);
  }

  // Customer self-registration. Reuses the same User model and login flow as
  // admin/staff — the only difference is the role assigned here.
  async register(dto: RegisterDto) {
    const email = dto.email.trim().toLowerCase();
    const existing = await this.findUserByEmail(email);
    if (existing) throw new ConflictException('An account with this email already exists');

    const passwordHash = await bcrypt.hash(dto.password, SALT_ROUNDS);

    let user;
    try {
      user = await this.prisma.user.create({
        data: {
          name: dto.name,
          email,
          phone: dto.phone,
          passwordHash,
          role: Role.CUSTOMER,
        },
      });
    } catch (err) {
      // Two simultaneous registrations for one email: the unique index
      // decides; report it as a conflict instead of a 500.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('An account with this email already exists');
      }
      throw err;
    }

    const tokens = await this.issueTokens(user.id, user.email, user.role);
    return {
      ...tokens,
      user: { id: user.id, email: user.email, name: user.name, role: user.role },
    };
  }

  async login(dto: LoginDto) {
    const user = await this.findUserByEmail(dto.email);
    if (!user || !user.isActive) {
      await this.burnPasswordCheck(dto.password);
      throw new UnauthorizedException('Invalid credentials');
    }

    const passwordValid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!passwordValid) throw new UnauthorizedException('Invalid credentials');

    // This is the customer-facing storefront login — staff/admin accounts
    // authenticate through login()'s sibling, adminLogin(). Keeping these
    // two entry points role-checked (rather than one shared endpoint) is
    // what actually separates the customer and admin auth contexts: even
    // with correct admin credentials, hitting the storefront login can
    // never mint a "customer" session for an admin account, and vice
    // versa. Same generic message as a bad password, so this can't be used
    // to enumerate which accounts are staff.
    if (user.role !== Role.CUSTOMER) {
      throw new UnauthorizedException('Invalid credentials');
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    const tokens = await this.issueTokens(user.id, user.email, user.role);
    return {
      ...tokens,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
    };
  }

  // Admin/staff login — mirrors login() but for the admin panel. Kept as a
  // separate method (and separate controller route) rather than a shared
  // one with a "context" flag, so the role check can never accidentally be
  // skipped by a caller that forgets to pass it.
  async adminLogin(dto: LoginDto) {
    const user = await this.findUserByEmail(dto.email);
    if (!user || !user.isActive) {
      await this.burnPasswordCheck(dto.password);
      throw new UnauthorizedException('Invalid credentials');
    }

    const passwordValid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!passwordValid) throw new UnauthorizedException('Invalid credentials');

    if (!ADMIN_AUTH_ROLES.includes(user.role as (typeof ADMIN_AUTH_ROLES)[number])) {
      throw new UnauthorizedException('Invalid credentials');
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    const tokens = await this.issueTokens(user.id, user.email, user.role);
    return {
      ...tokens,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
    };
  }

  // GOOGLE LOGIN support (src/modules/auth/google). Same session shape and the same customer-only rule as login().
  async startCustomerSession(user: { id: string; email: string; name: string; role: Role; isActive: boolean }) {
    if (!user.isActive || user.role !== Role.CUSTOMER) throw new UnauthorizedException('Invalid credentials');
    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    const tokens = await this.issueTokens(user.id, user.email, user.role);
    return { ...tokens, user: { id: user.id, email: user.email, name: user.name, role: user.role } };
  }

  findCustomerByEmail(email: string) {
    return this.findUserByEmail(email);
  }

  // Password proof for linking Google to an existing account: identical checks and timing behaviour to login().
  async verifyCustomerPassword(email: string, password: string) {
    const user = await this.findUserByEmail(email);
    if (!user || !user.isActive) {
      await this.burnPasswordCheck(password);
      throw new UnauthorizedException('Invalid credentials');
    }
    if (!(await bcrypt.compare(password, user.passwordHash)) || user.role !== Role.CUSTOMER) {
      throw new UnauthorizedException('Invalid credentials');
    }
    return user;
  }

  async refresh(rawRefreshToken: string) {
    const tokenHash = this.hashToken(rawRefreshToken);
    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!stored || stored.revoked || stored.expiresAt < new Date()) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }
    // P6: a deactivated account could keep minting fresh token pairs for the
    // whole refresh lifetime (its access tokens were rejected, but the
    // refresh endpoint itself never noticed).
    if (!stored.user.isActive) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    // P6: revoke-then-issue was read-modify-write, so two concurrent
    // requests carrying the same refresh token both succeeded. Claiming the
    // token with a conditional update lets exactly one of them win.
    const claimed = await this.prisma.refreshToken.updateMany({
      where: { id: stored.id, revoked: false, expiresAt: { gt: new Date() } },
      data: { revoked: true },
    });
    if (claimed.count === 0) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const tokens = await this.issueTokens(
      stored.user.id,
      stored.user.email,
      stored.user.role,
    );
    return {
      ...tokens,
      user: {
        id: stored.user.id,
        email: stored.user.email,
        name: stored.user.name,
        role: stored.user.role,
      },
    };
  }

  async logout(rawRefreshToken: string) {
    const tokenHash = this.hashToken(rawRefreshToken);
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash },
      data: { revoked: true },
    });
    return { success: true };
  }

  // Always returns the same generic response whether or not the email
  // exists — telling the caller "no account with that email" would let
  // someone enumerate registered customer emails one guess at a time.
  // OPERATIONAL LOG EVENTS (greppable; none contains a token, an email address
  // or a user id):
  //   password_reset.email_service_unavailable  SMTP not configured — logged on
  //        EVERY request, whether or not the account exists; no mail is sent
  //   password_reset.email_accepted             the SMTP server accepted the
  //        message ("handed to the mail server", NOT proof of inbox delivery)
  //   password_reset.email_failed code=...      the SMTP server/transport
  //        rejected it; only an error CODE is logged (nodemailer messages can
  //        embed the recipient address)
  // The API RESPONSE is identical in every case, and the email is sent in the
  // background so response time does not reveal whether an account exists
  // (a send takes far longer than the lookup). Residual: accepted/failed events
  // are only emitted for real accounts, so someone WITH log access could infer
  // existence from them — they carry no identifier, but that is not zero signal.
  async forgotPassword(email: string) {
    const genericResponse = {
      message: 'If an account exists for that email, a password reset link has been sent.',
    };

    const emailAvailable = this.email.isConfigured();
    if (!emailAvailable) {
      this.logger.warn(
        'password_reset.email_service_unavailable: a reset was requested but SMTP is not configured; no email can be sent',
      );
    }

    const user = await this.findUserByEmail(email);
    if (!user || !user.isActive) return genericResponse;

    const devPrintLinks =
      this.config.get<string>('env') === 'development' &&
      process.env.DEV_LOG_RESET_LINKS === 'true';

    // Without a mail transport (and no explicit dev opt-in) a token could never
    // reach the user, so none is created.
    if (!emailAvailable && !devPrintLinks) return genericResponse;

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = this.hashToken(rawToken);
    const expiresAt = this.addDuration(new Date(), '30m');

    await this.prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash, expiresAt },
    });

    // The link targets the storefront page /account/reset-password, which reads
    // the `token` query parameter (verified in the frontend source).
    const resetUrl = `${this.getResetBaseUrl()}/account/reset-password?token=${rawToken}`;

    if (emailAvailable) {
      // Deliberately NOT awaited (see the note above); failures are logged by
      // deliverResetEmail and can never reach the API caller.
      void this.deliverResetEmail(user.email, user.name, resetUrl);
    }

    // Local development ONLY, and only when explicitly enabled with
    // DEV_LOG_RESET_LINKS=true — otherwise tokens never reach any log.
    if (devPrintLinks) {
      // eslint-disable-next-line no-console
      console.log(`[dev] password reset link: ${resetUrl}`);
    }

    return genericResponse;
  }

  private async deliverResetEmail(to: string, name: string, resetUrl: string) {
    try {
      await this.email.send({
        to,
        subject: 'Reset your password',
        html:
          `<p>Hello ${escapeHtml(name)},</p>` +
          `<p>We received a request to reset your password. This link is valid for 30 minutes:</p>` +
          `<p><a href="${resetUrl}">Reset password</a></p>` +
          `<p>If you did not request this, you can ignore this email.</p>`,
      });
      this.logger.log('password_reset.email_accepted: the SMTP server accepted a reset email');
    } catch (err) {
      const e = err as { code?: string; responseCode?: number; name?: string };
      this.logger.error(
        `password_reset.email_failed code=${e?.code ?? (e?.responseCode ? `SMTP_${e.responseCode}` : (e?.name ?? 'UNKNOWN'))}`,
      );
    }
  }

  async resetPassword(rawToken: string, newPassword: string) {
    const tokenHash = this.hashToken(rawToken);
    const stored = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash },
    });

    if (!stored || stored.used || stored.expiresAt < new Date()) {
      throw new UnauthorizedException('This reset link is invalid or has expired');
    }

    const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);

    // P6: the token was checked then marked used in separate statements, so a
    // link opened twice at once could be redeemed twice. The conditional
    // claim below succeeds for exactly one request; the password change and
    // session revocation commit together with it.
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.passwordResetToken.updateMany({
        where: { id: stored.id, used: false, expiresAt: { gt: new Date() } },
        data: { used: true },
      });
      if (claimed.count === 0) {
        throw new UnauthorizedException('This reset link is invalid or has expired');
      }
      await tx.user.update({
        where: { id: stored.userId },
        data: { passwordHash },
      });
      await tx.refreshToken.updateMany({
        where: { userId: stored.userId },
        data: { revoked: true },
      });
    });

    return { success: true };
  }

  private async issueTokens(userId: string, email: string, role: string) {
    const refreshToken = crypto.randomBytes(48).toString('hex');
    const tokenHash = this.hashToken(refreshToken);
    const now = new Date();
    const refreshExpiresIn = this.config.get<string>('jwt.refreshExpiresIn') || '7d';
    const accessExpiresIn = this.config.get<string>('jwt.accessExpiresIn') || '15m';
    // Validate the same configured duration before writing a session row.
    durationMs(accessExpiresIn);
    const expiresAt = this.addDuration(now, refreshExpiresIn);

    const row = await this.prisma.refreshToken.create({
      data: { userId, tokenHash, expiresAt },
    });
    const accessToken = this.jwt.sign(
      { sub: userId, email, role, sid: row.id },
      {
        secret: this.config.get<string>('jwt.accessSecret'),
        expiresIn: accessExpiresIn as StringValue,
      },
    );
    return { accessToken, refreshToken };
  }

  private hashToken(token: string) {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private addDuration(date: Date, duration: string) {
    const match = duration.match(/^(\d+)\s?(s|m|h|d)$/);
    if (!match) return new Date(date.getTime() + 7 * 24 * 60 * 60 * 1000);
    const [, num, unit] = match;
    const n = parseInt(num, 10);
    const multipliers: Record<string, number> = {
      s: 1000,
      m: 60000,
      h: 3600000,
      d: 86400000,
    };
    return new Date(date.getTime() + n * multipliers[unit]);
  }
}
