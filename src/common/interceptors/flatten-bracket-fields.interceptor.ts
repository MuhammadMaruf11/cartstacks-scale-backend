import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';

// multer/busboy parse multipart/form-data fields *literally* — a field
// named `seo[metaTitle]` lands as the literal key `"seo[metaTitle]"` on
// `req.body`, NOT as a nested `req.body.seo.metaTitle` the way `qs` would
// parse it for a `application/x-www-form-urlencoded` body. The admin
// product form relies on that bracket convention to send the nested `seo`
// object over multipart (see ProductFormComp.tsx: `seo[metaTitle]`,
// `seo[metaDescription]`, `seo[metaTags]`).
//
// Left unhandled, those flat "seo[metaTitle]" keys are neither a valid
// `seo` value nor a recognized DTO property, so with this app's global
// `whitelist: true, forbidNonWhitelisted: true` ValidationPipe (see
// main.ts) they get rejected outright — every product create/update that
// includes SEO fields via the admin form fails validation.
//
// Interceptors run before Pipes in Nest's request pipeline, so rewriting
// the raw `req.body` here — turning any `prefix[key]` field into a real
// nested `body[prefix][key]` and removing the flat key — lets the DTO's
// existing `seo` transform (create-products.dto.ts) see the shape it
// already expects, with no change to the DTO/validation logic itself.
@Injectable()
export class FlattenBracketFieldsInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const request = context.switchToHttp().getRequest();
    const body: unknown = request?.body;

    if (body && typeof body === 'object') {
      const target = body as Record<string, unknown>;
      for (const key of Object.keys(target)) {
        const match = /^([^[\]]+)\[([^[\]]+)\]$/.exec(key);
        if (!match) continue;

        const [, prefix, inner] = match;
        const existing = target[prefix];
        const nested: Record<string, unknown> =
          existing && typeof existing === 'object' && !Array.isArray(existing)
            ? (existing as Record<string, unknown>)
            : {};

        nested[inner] = target[key];
        target[prefix] = nested;
        delete target[key];
      }
    }

    return next.handle();
  }
}
