import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { isTrustedOrigin, csrfTokenMatches, requiresCsrf } from '../auth/csrf';

@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const cookieMode = this.config.get<string>('auth.cookieMode') !== 'legacy';
    if (!requiresCsrf(req, cookieMode)) return true;
    const origins = this.config.get<string[]>('cors.origin') ?? [];
    if (!isTrustedOrigin(req, origins)) throw new ForbiddenException('CSRF_ORIGIN_DENIED');
    if (!csrfTokenMatches(req, this.config.getOrThrow<string>('jwt.refreshSecret'))) throw new ForbiddenException('CSRF_TOKEN_INVALID');
    return true;
  }
}
