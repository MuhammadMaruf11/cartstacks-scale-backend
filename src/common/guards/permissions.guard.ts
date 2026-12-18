import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ALL_PERMISSIONS_KEY, PERMISSIONS_KEY } from '../decorators/require-permissions.decorator';
import { PermissionsService } from '../../modules/rbac/permissions.service';

// SECURITY REQUIREMENTS (section 17) — this is the actual server-side
// enforcement point; nothing on the frontend (hidden buttons, hidden menu
// items) is trusted as security. Registered globally in app.module.ts
// alongside JwtAuthGuard/RolesGuard, same pattern.
//
// Deliberately does NOT throw the special "ROLE_NOT_ALLOWED" message
// RolesGuard uses — that string is specifically intercepted by the
// frontend's axios interceptor to force-clear the session and redirect to
// login (see lib/axios.ts), which is correct for "this token/identity is
// the wrong context for this route entirely" but wrong here: lacking one
// specific granular permission is an ordinary, displayable authorization
// denial for an otherwise-valid session, not a reason to log someone out.
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly permissions: PermissionsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredPermissions = this.reflector.getAllAndOverride<string[]>(
      PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()],
    );
    const requiredAll = this.reflector.getAllAndOverride<string[]>(
      ALL_PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()],
    );
    const hasAny = !!requiredPermissions && requiredPermissions.length > 0;
    const hasAll = !!requiredAll && requiredAll.length > 0;
    if (!hasAny && !hasAll) return true;

    const request = context.switchToHttp().getRequest();
    const user = request.user;
    if (!user?.id) {
      throw new ForbiddenException('PERMISSION_DENIED');
    }

    if (hasAny) {
      const allowed = await this.permissions.userHasAnyPermission(
        user.id,
        requiredPermissions,
      );
      if (!allowed) {
        throw new ForbiddenException(
          `PERMISSION_DENIED: missing one of [${requiredPermissions.join(', ')}]`,
        );
      }
    }
    // every listed permission is needed (checked one by one so the message names what is missing)
    if (hasAll) {
      for (const key of requiredAll) {
        if (!(await this.permissions.userHasAnyPermission(user.id, [key]))) {
          throw new ForbiddenException(
            `PERMISSION_DENIED: missing [${key}]`,
          );
        }
      }
    }
    return true;
  }
}
