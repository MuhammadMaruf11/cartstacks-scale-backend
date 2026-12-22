/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call */
/**
 * REAL Nest dependency injection and a REAL HTTP round trip (supertest) for @RequireModule + ModuleEnabledGuard inside a Nest module.
 * STAND-INS: Prisma, Redis (in-memory). The global JWT/roles guards are not part of this probe app.
 */
import { Controller, Get, INestApplication, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuditLogService } from '../rbac/audit-log.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { RequireModule } from './module-enabled.decorator';
import { ModuleEnabledGuard } from './module-enabled.guard';
import {
  FEATURE_REGISTRY_TOKEN,
  PlatformFeaturesService,
} from './platform-features.service';
import { DEFAULT_REGISTRY } from './feature-registry';

@Controller('probe')
class ProbeController {
  @RequireModule('newsletter')
  @Get('gated')
  gated() {
    return { ok: true };
  }
  @Get('open')
  open() {
    return { ok: true };
  }
}

describe('ModuleEnabledGuard inside a real Nest application', () => {
  let app: INestApplication;
  let svc: PlatformFeaturesService;

  beforeAll(async () => {
    const stored = new Map<string, unknown>();
    const prisma = {
      siteSetting: {
        findUnique: ({ where }: any) =>
          Promise.resolve(
            stored.has(where.key) ? { value: stored.get(where.key) } : null,
          ),
      },
    };
    const cache = new Map<string, unknown>();
    const redis = {
      getOrSet: async (k: string, _t: number, l: () => Promise<unknown>) => {
        if (cache.has(k)) return cache.get(k);
        const v = await l();
        cache.set(k, v);
        return v;
      },
      del: (k: string) => Promise.resolve(void cache.delete(k)),
    };
    @Module({
      controllers: [ProbeController],
      providers: [
        PlatformFeaturesService,
        ModuleEnabledGuard,
        { provide: FEATURE_REGISTRY_TOKEN, useValue: DEFAULT_REGISTRY },
        { provide: PrismaService, useValue: prisma },
        { provide: RedisService, useValue: redis },
        { provide: AuditLogService, useValue: { record: jest.fn() } },
      ],
    })
    class ProbeModule {}
    const mod = await Test.createTestingModule({
      imports: [ProbeModule],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
    svc = mod.get(PlatformFeaturesService);
    (svc as any).stored = stored;
    (svc as any).cacheRef = cache;
    (globalThis as any).__probe = { stored, cache };
  });
  afterAll(() => app.close());

  it('default (no configuration): the gated route works exactly as before', async () => {
    await request(app.getHttpServer()).get('/probe/gated').expect(200);
    await request(app.getHttpServer()).get('/probe/open').expect(200);
  });

  it('disabled module: 403 with code MODULE_DISABLED on the gated route only; the open route is untouched', async () => {
    const { stored, cache } = (globalThis as any).__probe;
    stored.set('__platform__:feature_config', {
      v: 1,
      revision: 1,
      modules: { newsletter: { enabled: false } },
      flags: {},
      ui: {},
    });
    cache.clear();
    (svc as any).local = null;
    const res = await request(app.getHttpServer())
      .get('/probe/gated')
      .expect(403);
    expect(res.body.code).toBe('MODULE_DISABLED');
    expect(res.body.message).toMatch(/newsletter/);
    await request(app.getHttpServer()).get('/probe/open').expect(200);
  });
});
