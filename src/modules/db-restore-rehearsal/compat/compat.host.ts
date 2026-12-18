/**
 * PHASE 09DBD — the real `CompatHost`: the ACTUAL AppModule (same modules, providers, guards, interceptors, pipes, versioning) and the generated
 * Prisma Client, started inside the isolated compatibility process. Imported ONLY by compat.child.ts — never by the server (importing AppModule from
 * the restore module would be a cycle).
 *
 * The module graph is DERIVED from AppModule's own metadata so it cannot drift; exactly one import is replaced: the ThrottlerModule, whose
 * PostgreSQL counter storage would write to the database on strict routes, is swapped for the library's in-memory storage (reported as STUBBED).
 * Everything else is the application as it is. No NestJS testing package is needed (production images omit dev dependencies).
 */
import 'reflect-metadata';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { ValidationPipe, VersioningType, Module } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { Prisma } from '@prisma/client';
import { AppModule } from '../../../app.module';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../redis/redis.service';
import { JobsService } from '../../../jobs/jobs.service';
import { EmailService } from '../../email/email.service';
import { clampPaginationInUrl } from '../../../common/utils/pagination-clamp.util';
import { RAW_QUERIES } from './compat.checks';
import type { CompatHost, EnumMeta, HttpResult, ModelMeta, RawName, RuntimeFacts } from './compat.checks';

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export class NestCompatHost implements CompatHost {
  private app: INestApplication | null = null; private prisma: any = null; private base = ''; private stubbed = false;
  constructor(private readonly env: NodeJS.ProcessEnv, private readonly requestTimeoutMs: number) {}

  async build(): Promise<void> {
    const imports = ((Reflect.getMetadata('imports', AppModule) as unknown[]) ?? []).map((m) => {
      if (m && typeof m === 'object' && (m as { module?: unknown }).module === ThrottlerModule) { this.stubbed = true; return ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100_000 }]); }
      return m;
    });
    const providers = (Reflect.getMetadata('providers', AppModule) as unknown[]) ?? [];
    class CompatAppModule {}
    Module({ imports: imports as never[], providers: providers as never[] })(CompatAppModule);
    this.app = await NestFactory.create(CompatAppModule, { logger: ['error'], abortOnError: false });
    this.app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    this.app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } }));
    this.app.use((req: { url: string }, _res: unknown, next: () => void) => { req.url = clampPaginationInUrl(req.url); next(); });
    this.prisma = this.app.get(PrismaService); // constructed, NOT connected, no hook has run
  }
  private need<T>(v: T | null): T { if (!v) throw new Error('NOT_BUILT'); return v; }
  async raw(name: RawName): Promise<string[]> {
    const sql = RAW_QUERIES[name]; if (!sql) throw new Error('RAW_NOT_ALLOWED');
    const rows = (await this.need(this.prisma).$queryRawUnsafe(sql)) as Array<{ v: unknown }>;
    return rows.map((r) => String(r.v));
  }
  async init(): Promise<void> { await this.need(this.app).init(); }
  async listen(): Promise<void> {
    const app = this.need(this.app); await app.listen(Number(this.env.COMPAT_HTTP_PORT), '127.0.0.1');
    const a = app.getHttpServer().address() as AddressInfo; this.base = `http://127.0.0.1:${a.port}`;
  }
  models(): ModelMeta[] {
    return Prisma.dmmf.datamodel.models.map((m) => {
      const ids = m.fields.filter((f) => f.isId).map((f) => f.name); const pk = (m.primaryKey as { fields?: string[] } | null)?.fields ?? [];
      return { name: m.name, dbName: m.dbName ?? m.name, delegate: m.name.charAt(0).toLowerCase() + m.name.slice(1), idFields: ids.length ? ids : pk, relations: m.fields.filter((f) => f.kind === 'object').map((f) => ({ name: f.name, isList: f.isList, type: f.type })) };
    });
  }
  enums(): EnumMeta[] { return Prisma.dmmf.datamodel.enums.map((e) => ({ name: e.name, dbName: e.dbName ?? e.name, values: e.values.map((v) => v.name) })); }
  async probeModel(m: ModelMeta): Promise<{ count: number; firstId: Record<string, unknown> | null }> {
    const d = this.need(this.prisma)[m.delegate]; if (!d) throw new Error('NO_DELEGATE');
    const count = await d.count();
    const first = m.idFields.length ? await d.findFirst({ select: Object.fromEntries(m.idFields.map((f) => [f, true])) }) : null;
    return { count: Number(count), firstId: first ?? null };
  }
  async probeRelations(m: ModelMeta, relations: string[]): Promise<void> { await this.need(this.prisma)[m.delegate].findFirst({ include: Object.fromEntries(relations.map((r) => [r, true])) }); }
  async firstUser(role: 'SUPER_ADMIN' | 'CUSTOMER') { return (await this.need(this.prisma).user.findFirst({ where: { role, isActive: true }, select: { id: true, email: true, role: true } })) ?? null; }
  async firstId(model: string): Promise<string | null> {
    const d = this.need(this.prisma)[model.charAt(0).toLowerCase() + model.slice(1)]; const r = await d.findFirst({ select: { id: true } }); return r?.id ? String(r.id) : null;
  }
  /** an access token signed with the EPHEMERAL secret of this process (random per run, never leaves it); the real guards then check it and the user in the restored database */
  mintToken(u: { id: string; email: string; role: string }): string {
    const secret = this.env.JWT_ACCESS_SECRET; if (!secret) throw new Error('NO_SECRET');
    const iat = Math.floor(Date.now() / 1000); const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' })); const body = b64(JSON.stringify({ sub: u.id, email: u.email, role: u.role, iat, exp: iat + 300 }));
    return `${head}.${body}.${createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url')}`;
  }
  async http(path: string, token: string | null): Promise<HttpResult> {
    const res = await fetch(`${this.base}${path}`, { method: 'GET', headers: token ? { authorization: `Bearer ${token}`, accept: 'application/json' } : { accept: 'application/json' }, signal: AbortSignal.timeout(this.requestTimeoutMs) });
    let json = false; let statusField: string | null = null;
    try { const j = (await res.json()) as Record<string, unknown> | null; json = true; const s = (j as { status?: unknown } | null)?.status ?? ((j as { data?: { status?: unknown } } | null)?.data?.status); statusField = typeof s === 'string' ? s : null; } catch { json = false; }
    return { status: res.status, json, statusField };
  }
  runtime(): RuntimeFacts {
    const app = this.need(this.app); const g = <T>(t: new (...a: never[]) => T): T | null => { try { return app.get(t, { strict: false }); } catch { return null; } };
    const redis = g(RedisService); const jobs = g(JobsService); const email = g(EmailService); const cfg = g(ConfigService);
    const pay = cfg?.get<Record<string, Record<string, unknown>>>('paymentGateways'); const cl = cfg?.get<Record<string, unknown>>('cloudinary');
    return {
      redisEnabled: redis ? Boolean(redis.enabled) : null, queueMode: jobs ? jobs.mode() : null, smtpConfigured: email ? email.isConfigured() : null,
      paymentConfigured: pay ? Object.values(pay).some((g2) => Object.entries(g2).some(([k, v]) => k !== 'sandbox' && !!v)) : null,
      mediaConfigured: cl ? !!(cl.cloudName || cl.apiKey || cl.apiSecret) : null, rateLimitStorage: this.stubbed ? 'MEMORY' : 'UNKNOWN', throttlerStubbed: this.stubbed,
    };
  }
  envNames(): string[] { return Object.keys(this.env).filter((k) => this.env[k] !== undefined); }
  async close(): Promise<void> { if (this.app) { const a = this.app; this.app = null; await a.close(); } }
}
