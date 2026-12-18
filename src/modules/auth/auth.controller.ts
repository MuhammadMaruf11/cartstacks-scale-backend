import { Body, Controller, ForbiddenException, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Role } from '@prisma/client';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import {
  authCookieConfig, AuthContext, AUTH_COOKIE_NAMES, CSRF_COOKIE_NAME, clearAuthCookies,
  refreshTokenFromRequest, setAuthCookies, setCsrfCookie,
} from '../../common/auth/auth-cookie';
import { createCsrfToken, isTrustedOrigin, isValidCsrfToken } from '../../common/auth/csrf';

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  private readonly cookies;
  constructor(private readonly authService: AuthService, private readonly config: ConfigService) {
    this.cookies = authCookieConfig(config);
  }

  private sessionContext(session: { user: { role: string } }): AuthContext {
    if (session.user.role === Role.CUSTOMER) return 'customer';
    const role = session.user.role;
    if ([Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF].some((allowedRole) => allowedRole === role)) return 'admin';
    throw new ForbiddenException('AUTH_CONTEXT_MISMATCH');
  }

  private responseSession(res: Response, context: AuthContext, session: { accessToken: string; refreshToken: string; user: any; [key: string]: any }) {
    setAuthCookies(res, this.cookies, context, session as { accessToken: string; refreshToken: string });
    res.set('Cache-Control', 'no-store');
    if (this.cookies.mode === 'cookie') {
      const { accessToken: _access, refreshToken: _refresh, ...publicSession } = session;
      return publicSession;
    }
    return session;
  }

  @Public()
  @Get('csrf')
  csrf(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const origins = this.config.get<string[]>('cors.origin') ?? [];
    if (!isTrustedOrigin(req, origins)) throw new ForbiddenException('CSRF_ORIGIN_DENIED');
    const secret = this.config.getOrThrow<string>('jwt.refreshSecret');
    const existing = (req.cookies as Record<string, string> | undefined)?.[CSRF_COOKIE_NAME];
    const token = isValidCsrfToken(existing, secret) ? existing : createCsrfToken(secret);
    setCsrfCookie(res, this.cookies, token);
    res.set('Cache-Control', 'no-store');
    return { csrfToken: token };
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Public()
  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  async register(@Body() dto: RegisterDto, @Res({ passthrough: true }) res: Response) {
    const session = await this.authService.register(dto);
    return this.responseSession(res, 'customer', session);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(@Body() dto: LoginDto, @Res({ passthrough: true }) res: Response) {
    const session = await this.authService.login(dto);
    return this.responseSession(res, 'customer', session);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Public()
  @Post('admin/login')
  @HttpCode(HttpStatus.OK)
  async adminLogin(@Body() dto: LoginDto, @Res({ passthrough: true }) res: Response) {
    const session = await this.authService.adminLogin(dto);
    return this.responseSession(res, 'admin', session);
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    let context: AuthContext | undefined;
    try {
      context = this.cookies.mode === 'cookie' ? this.requestContext(req) : this.optionalCleanupContext(req);
      const session = await this.authService.refresh(refreshTokenFromRequest(req, this.cookies));
      const actualContext = this.sessionContext(session);
      if (context && context !== actualContext) throw new ForbiddenException('AUTH_CONTEXT_MISMATCH');
      return this.responseSession(res, actualContext, session);
    } catch (error) {
      // A session probe on a public login page can receive 401 before the
      // user signs in. Do not emit a clearing Set-Cookie for an absent refresh
      // cookie: that response can arrive after login and erase the new session.
      const cookies = req.cookies as Record<string, string> | undefined;
      if (context && cookies?.[AUTH_COOKIE_NAMES[context].refresh]) {
        clearAuthCookies(res, this.cookies, context);
      }
      res.set('Cache-Control', 'no-store');
      throw error;
    }
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    let context: AuthContext | undefined;
    try {
      context = this.cookies.mode === 'cookie' ? this.requestContext(req) : this.optionalCleanupContext(req);
      await this.authService.logout(refreshTokenFromRequest(req, this.cookies));
      return { success: true };
    } finally {
      if (context) clearAuthCookies(res, this.cookies, context);
      res.set('Cache-Control', 'no-store');
    }
  }

  private requestContext(req: Request): AuthContext {
    const header = req.get('x-auth-context');
    if (header === 'admin' || header === 'customer') return header;
    if (header) throw new ForbiddenException('AUTH_CONTEXT_INVALID');
    const cookies = req.cookies as Record<string, string> | undefined;
    const found = (['admin', 'customer'] as const).filter((c) => cookies?.[AUTH_COOKIE_NAMES[c].refresh]);
    if (found.length === 1) return found[0];
    throw new ForbiddenException('AUTH_CONTEXT_REQUIRED');
  }

  // Cleanup must be conservative when legacy clients omit the context header.
  // If both context cookies exist, guessing would sign the user out everywhere.
  private optionalCleanupContext(req: Request): AuthContext | undefined {
    const header = req.get('x-auth-context');
    if (header === 'admin' || header === 'customer') return header;
    if (header) return undefined;
    const cookies = req.cookies as Record<string, string> | undefined;
    const found = (['admin', 'customer'] as const).filter((c) => cookies?.[AUTH_COOKIE_NAMES[c].refresh]);
    return found.length === 1 ? found[0] : undefined;
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Public()
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto.email);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Public()
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto.token, dto.newPassword);
  }
}
