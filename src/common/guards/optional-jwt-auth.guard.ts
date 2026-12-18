import { Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

// Same 'jwt' passport strategy as the real JwtAuthGuard, but never throws.
// A guest request (no token, or an invalid/expired one) just proceeds with
// req.user left unset — it does NOT get treated as authenticated with a
// fabricated identity. Only ever add this where the route must genuinely
// work for anonymous callers; everything else should use the real guard.
@Injectable()
export class OptionalJwtAuthGuard extends AuthGuard('jwt') {
  handleRequest(err: any, user: any) {
    return user || null;
  }
}
