import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Public } from '../../../common/decorators/public.decorator';
import { authCookieConfig, cookieOptions, setAuthCookies } from '../../../common/auth/auth-cookie';
import { GOOGLE_STATE_COOKIE, GoogleAuthService } from './google-auth.service';

class TicketDto {
  @IsString()
  @MaxLength(2000)
  ticket: string;
}

class LinkDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  ticket?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  password: string;
}

const GOOGLE_LINK_COOKIE = 'bikubuy_google_link';

// Customer Google login. Admin authentication (/auth/admin/login) and RBAC are untouched.
@ApiTags('Auth')
@Controller('auth/google')
export class GoogleAuthController {
  private readonly cookies;
  constructor(private readonly google: GoogleAuthService, private readonly config: ConfigService) {
    this.cookies = authCookieConfig(config);
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Public()
  @Get('start')
  start(@Query('returnTo') returnTo: string | undefined, @Res() res: Response) {
    const r = this.google.start(returnTo);
    if (r.cookie) {
      res.cookie(GOOGLE_STATE_COOKIE, r.cookie, {
        httpOnly: true,
        sameSite: 'lax', // sent on the top-level redirect back from Google
        secure: this.cookies.secure,
        path: '/v1/auth/google',
        ...(this.cookies.domain ? { domain: this.cookies.domain } : {}),
        maxAge: 10 * 60 * 1000,
      });
    }
    res.set('Cache-Control', 'no-store');
    res.redirect(302, r.redirectUrl);
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Public()
  @Get('callback')
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const cookies = (req as Request & { cookies?: Record<string, string> }).cookies ?? {};
    const url = await this.google.handleCallback({ code, state, error }, cookies[GOOGLE_STATE_COOKIE]);
    res.clearCookie(GOOGLE_STATE_COOKIE, {
      path: '/v1/auth/google', secure: this.cookies.secure, sameSite: 'lax',
      ...(this.cookies.domain ? { domain: this.cookies.domain } : {}),
    }); // single use
    res.set('Cache-Control', 'no-store');
    if (this.cookies.mode === 'cookie') {
      const parsed = new URL(url);
      const ticket = parsed.searchParams.get('ticket');
      if (ticket) {
        const session = await this.google.exchangeTicket(ticket);
        setAuthCookies(res, this.cookies, 'customer', session);
        const web = (this.config.get<string>('webAppUrl') || 'http://localhost:3000').replace(/\/+$/, '');
        const callback = new URL('/account/google/callback', web);
        callback.searchParams.set('cookieAuth', '1');
        callback.searchParams.set('returnTo', session.returnTo);
        res.redirect(302, callback.toString());
        return;
      }
      const linkTicket = parsed.searchParams.get('google_link');
      if (linkTicket) {
        res.cookie(GOOGLE_LINK_COOKIE, linkTicket, cookieOptions(this.cookies, '/v1/auth/google/link', 10 * 60 * 1000));
        parsed.searchParams.delete('google_link');
        res.redirect(302, parsed.toString());
        return;
      }
    }
    res.redirect(302, url);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Public()
  @Post('exchange')
  @HttpCode(HttpStatus.OK)
  async exchange(@Body() dto: TicketDto, @Res({ passthrough: true }) res: Response) {
    const session = await this.google.exchangeTicket(dto.ticket);
    if (this.cookies.mode !== 'cookie') return session;
    setAuthCookies(res, this.cookies, 'customer', session);
    res.set('Cache-Control', 'no-store');
    const { accessToken: _access, refreshToken: _refresh, ...publicSession } = session;
    return publicSession;
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Public()
  @Post('link')
  @HttpCode(HttpStatus.OK)
  async link(@Body() dto: LinkDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const linkCookieOptions = cookieOptions(this.cookies, '/v1/auth/google/link', 0);
    try {
      const cookieTicket = (req as Request & { cookies?: Record<string, string> }).cookies?.[GOOGLE_LINK_COOKIE];
      const ticket = this.cookies.mode === 'cookie' ? cookieTicket : dto.ticket;
      if (!ticket) throw new Error('Google account link session is missing or expired');
      const session = await this.google.linkWithPassword(ticket, dto.password);
      res.clearCookie(GOOGLE_LINK_COOKIE, linkCookieOptions);
      if (this.cookies.mode !== 'cookie') return session;
      setAuthCookies(res, this.cookies, 'customer', session);
      res.set('Cache-Control', 'no-store');
      const { accessToken: _access, refreshToken: _refresh, ...publicSession } = session;
      return publicSession;
    } catch (error) {
      res.clearCookie(GOOGLE_LINK_COOKIE, linkCookieOptions);
      throw error;
    }
  }
}
