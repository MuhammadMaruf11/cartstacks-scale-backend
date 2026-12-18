import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-jwt';
import type { Request } from 'express';
import { PrismaService } from 'src/prisma/prisma.service';
import { extractAccessToken } from '../../../common/auth/auth-cookie';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {
    const cookieMode = config.get<string>('auth.cookieMode') === 'legacy' ? 'legacy' : 'cookie';
    super({
      // Cookie mode is deliberately strict: Authorization headers are not consulted.
      jwtFromRequest: (req: Request | null) =>
        req ? extractAccessToken(req, cookieMode) : null,
      ignoreExpiration: false,
      secretOrKey: JwtStrategy.requireAccessSecret(),
    });
  }

  private static requireAccessSecret(): string {
    const secret = process.env.JWT_ACCESS_SECRET;
    if (!secret)
      throw new Error(
        'JWT_ACCESS_SECRET is not set; refusing to start without it',
      );
    return secret;
  }

  async validate(payload: {
    sub: string;
    email: string;
    role: string;
    sid?: string;
  }) {
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
    });
    if (!user || !user.isActive)
      throw new UnauthorizedException('User not found or inactive');

    // Strict cookie mode ties access JWTs to the persisted refresh-session row.
    // Rotation, logout, reset and account invalidation revoke access immediately.
    if (this.config.get<string>('auth.cookieMode') === 'cookie') {
      if (!payload.sid)
        throw new UnauthorizedException('Invalid or expired session');
      const session = await this.prisma.refreshToken.findUnique({
        where: { id: payload.sid },
      });
      if (
        !session ||
        session.userId !== user.id ||
        session.revoked ||
        session.expiresAt <= new Date()
      ) {
        throw new UnauthorizedException('Invalid or expired session');
      }
    }

    return { id: user.id, email: user.email, role: user.role };
  }
}
