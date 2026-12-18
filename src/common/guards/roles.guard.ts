/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { ROLES_KEY } from '../decorators/roles.decorator';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!requiredRoles || requiredRoles.length === 0) return true;

    const { user } = context.switchToHttp().getRequest();
    if (!requiredRoles.includes(user?.role)) {
      // A distinct, machine-checkable reason (rather than letting Nest throw
      // its generic default) so the frontend can tell "this identity/token
      // is the wrong role/context for this route" apart from an ordinary
      // domain-level 403 thrown elsewhere (e.g. "not your own order") — see
      // lib/axios.ts on the frontend. Only this specific case should clear
      // the session and redirect to login; other 403s are just displayed.
      throw new ForbiddenException('ROLE_NOT_ALLOWED');
    }
    return true;
  }
}
