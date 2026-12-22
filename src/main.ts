/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-floating-promises */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { ValidationPipe, VersioningType } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import helmet from 'helmet';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import { json, urlencoded } from 'express';
import { AppModule } from './app.module';
import { clampPaginationInUrl } from './common/utils/pagination-clamp.util';
import { requestContextMiddleware } from './common/middleware/request-context.middleware';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    bufferLogs: true,
  });

  const config = app.get(ConfigService);

  // Run OnModuleDestroy hooks (Prisma $disconnect, Redis quit, BullMQ workers)
  // on SIGTERM/SIGINT so `docker stop` shuts down cleanly.
  app.enableShutdownHooks();

  app.use(requestContextMiddleware);

  // P6: behind a reverse proxy / load balancer (Docker, Nginx, Cloudflare,
  // Render …) every request otherwise appears to come from the proxy's IP, so
  // the per-IP rate limiter (ThrottlerGuard) either throttles all customers
  // together or can't tell attackers apart. Opt-in via TRUST_PROXY — a number
  // of hops ("1"), "true", or an Express trust-proxy expression. Unset keeps
  // the previous behaviour exactly (safe default: never trust spoofable
  // X-Forwarded-For unless the operator says a proxy is in front).
  const trustProxy = process.env.TRUST_PROXY?.trim();
  if (trustProxy) {
    const value: string | number | boolean = /^\d+$/.test(trustProxy)
      ? Number(trustProxy)
      : trustProxy === 'true'
        ? true
        : trustProxy === 'false'
          ? false
          : trustProxy;
    app.getHttpAdapter().getInstance().set('trust proxy', value);
  }

  app.use(helmet());
  app.use(compression());
  app.use(cookieParser());

  // P6: bound ?limit= / ?page= for every list endpoint (public ones
  // included) before routing — see pagination-clamp.util.ts.
  app.use((req: { url: string }, _res: unknown, next: () => void) => {
    req.url = clampPaginationInUrl(req.url);
    next();
  });

  // PHASE 04: the visitor-tracking collector accepts at most 32 KB per request. This parser is registered BEFORE the global
  // 10 MB one, and body-parser skips a request that is already parsed, so only this route gets the small limit (413 above it).
  app.use('/v1/analytics/collect', json({ limit: '32kb' }));
  app.use(json({ limit: '10mb' }));
  app.use(urlencoded({ extended: true, limit: '10mb' }));

  app.enableCors({
    origin: config.get('cors.origin'),
    credentials: true,
    exposedHeaders: ['Content-Disposition', 'X-Preview-Count', 'X-Preview-Selected', 'X-Preview-Skipped', 'X-Export-Requested', 'X-Export-Included', 'X-Export-Issued', 'X-Export-Skipped', 'X-Export-Replay', 'X-Request-Id'],
  });

  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // strip unknown properties
      forbidNonWhitelisted: true,
      transform: true, // auto-transform payloads to DTO instances/types
      transformOptions: {
        enableImplicitConversion: true,
      },
    }),
  );

  // SWAGGER PRODUCTION EXPOSURE (final polish pass, item 7) — the project
  // already has a clean existing env pattern for this
  // (config.get('env'), sourced from NODE_ENV and validated by
  // env.validation.ts's zod schema as 'development' | 'test' |
  // 'production'), so this reuses that rather than introducing any new
  // configuration mechanism. Docs remain fully available in development/
  // test (unchanged default behavior, nothing to break in local workflows)
  // and are simply not registered at all in production.
  const isProduction = config.get<string>('env') === 'production';
  if (!isProduction) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('E-commerce API')
      .setDescription('Backend API for the storefront + admin panel')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('api/docs', app, document);
  }

  const port = config.get<number>('port', 4000);
  await app.listen(port, '0.0.0.0');
  console.log(`🚀 Server running on http://localhost:${port}`);
  if (!isProduction) {
    console.log(`📄 Swagger docs on http://localhost:${port}/api/docs`);
  }
}
bootstrap();
