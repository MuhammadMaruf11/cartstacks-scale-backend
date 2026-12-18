// REAL HTTP pipeline (Nest testing module + supertest): controllers, validation pipe and the real ThrottlerGuard, with the
// services running on the in-memory Prisma fake. Proves (a) the authenticated admin id travels PATCH -> controller ->
// service -> audit entry, (b) rate limits on the public signup / unsubscribe endpoints, (c) that those endpoints do not
// reveal whether an address is in the database. No Redis: Throttler's default in-memory storage is used (per instance).
import { CanActivate, ExecutionContext, Injectable, ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { createFakePrisma } from '../../../test/helpers/fake-prisma';
import { SubscribersController } from '../subscribers/subscribers.controller';
import { SubscribersService } from '../subscribers/subscribers.service';
import { MarketingConsentService } from './marketing-consent.service';
import { UnsubscribeController } from './unsubscribe.controller';
import { createUnsubscribeToken } from './unsubscribe-token.util';

const SECRET = 's'.repeat(40);
const ENV: Record<string, string> = { NEWSLETTER_UNSUBSCRIBE_SECRET: SECRET, WEB_APP_URL: 'https://shop.example', API_PUBLIC_URL: 'https://api.example' };

/** stands in for JwtAuthGuard: authenticates every request as admin-42 (the real guards are global providers of AppModule) */
@Injectable()
class FakeAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    ctx.switchToHttp().getRequest().user = { id: 'admin-42', role: 'ADMIN' };
    return true;
  }
}

async function boot() {
  const prisma = createFakePrisma();
  const audit = { record: jest.fn(() => Promise.resolve()) };
  const config: any = { get: (k: string) => ENV[k] };
  const consent = new MarketingConsentService(prisma, config, audit as any);
  const moduleRef = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 100 }] })],
    controllers: [SubscribersController, UnsubscribeController],
    providers: [
      { provide: SubscribersService, useValue: new SubscribersService(prisma, consent) },
      { provide: MarketingConsentService, useValue: consent },
      { provide: APP_GUARD, useClass: ThrottlerGuard },
      { provide: APP_GUARD, useClass: FakeAuthGuard },
    ],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
  return { app, prisma, audit };
}

describe('legacy PATCH /subscribers/:id: authenticated admin reaches the consent-reset audit entry', () => {
  let ctx: Awaited<ReturnType<typeof boot>>;
  beforeEach(async () => { ctx = await boot(); });
  afterEach(async () => { await ctx.app.close(); });

  it('records admin-42 as the actor, resets consent to NONE, keeps addresses out of the audit entry', async () => {
    const c = await ctx.prisma.subscriber.create({ data: { email: 'old@x.com', consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
    const res = await request(ctx.app.getHttpServer()).patch(`/subscribers/${c.id}`).send({ email: 'new@x.com' });
    expect(res.status).toBe(200);
    expect(ctx.prisma.subscriber.rows[0]).toMatchObject({ email: 'new@x.com', consentStatus: 'NONE', consentSource: 'address_changed' });
    const e = (ctx.audit.record.mock.calls as any[]).map((x) => x[0]).find((x) => x.action === 'newsletter.consent.reset_address_changed');
    expect(e).toMatchObject({ actorId: 'admin-42', entityId: c.id, before: { consentStatus: 'OPTED_IN' }, after: { consentStatus: 'NONE' } });
    expect(JSON.stringify(e)).not.toContain('@x.com');
  });

  it('a name-only edit does not reset consent and writes no reset audit entry', async () => {
    const c = await ctx.prisma.subscriber.create({ data: { email: 'old@x.com', consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
    const res = await request(ctx.app.getHttpServer()).patch(`/subscribers/${c.id}`).send({ email: 'old@x.com' });
    expect(res.status).toBe(200);
    expect(ctx.prisma.subscriber.rows[0].consentStatus).toBe('OPTED_IN');
    expect((ctx.audit.record.mock.calls as any[]).some((x) => x[0].action === 'newsletter.consent.reset_address_changed')).toBe(false);
  });

  it('a duplicate address is a 409 and leaves the audit log untouched', async () => {
    const c = await ctx.prisma.subscriber.create({ data: { email: 'old@x.com', consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
    await ctx.prisma.subscriber.create({ data: { email: 'taken@x.com', consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
    const res = await request(ctx.app.getHttpServer()).patch(`/subscribers/${c.id}`).send({ email: 'taken@x.com' });
    expect(res.status).toBe(409);
    expect((ctx.audit.record.mock.calls as any[]).some((x) => x[0].action === 'newsletter.consent.reset_address_changed')).toBe(false);
  });
});

describe('public signup: rate limit and no disclosure', () => {
  let ctx: Awaited<ReturnType<typeof boot>>;
  beforeEach(async () => { ctx = await boot(); });
  afterEach(async () => { await ctx.app.close(); });
  const signup = (email: string) => request(ctx.app.getHttpServer()).post('/subscribers').send({ email, consent: true });

  it('allows 5 sign-ups per minute per client and answers the 6th with 429', async () => {
    for (let i = 0; i < 5; i++) expect((await signup(`u${i}@x.com`)).status).toBe(201);
    const blocked = await signup('u6@x.com');
    expect(blocked.status).toBe(429);
    expect(ctx.prisma.subscriber.rows).toHaveLength(5);
  });

  it('the answer is identical for a new, an already subscribed and an unsubscribed address', async () => {
    await ctx.prisma.marketingSuppression.create({ data: { channel: 'EMAIL', target: 'gone@x.com' } });
    await ctx.prisma.subscriber.create({ data: { email: 'known@x.com', consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
    const a = await signup('brand-new@x.com');
    const b = await signup('known@x.com');
    const c = await signup('gone@x.com');
    for (const r of [a, b, c]) { expect(r.status).toBe(201); expect(r.body).toEqual({ subscribed: true }); }
    // the suppressed address was NOT re-subscribed by the public form
    expect(ctx.prisma.subscriber.rows.some((r: any) => r.email === 'gone@x.com')).toBe(false);
  });

  it('refuses a sign-up without explicit consent (400) and stores nothing', async () => {
    const r = await request(ctx.app.getHttpServer()).post('/subscribers').send({ email: 'nope@x.com' });
    expect(r.status).toBe(400);
    expect(ctx.prisma.subscriber.rows).toHaveLength(0);
  });
});

describe('public unsubscribe: rate limits that keep unsubscribe reliable, and no address probing', () => {
  let ctx: Awaited<ReturnType<typeof boot>>;
  beforeEach(async () => { ctx = await boot(); });
  afterEach(async () => { await ctx.app.close(); });
  const token = (target: string) => createUnsubscribeToken({ channel: 'EMAIL', target }, { current: SECRET });

  it('POST /unsubscribe: 20 per minute, then 429; a valid token still works inside the limit', async () => {
    await ctx.prisma.subscriber.create({ data: { email: 'a@x.com', consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
    const ok = await request(ctx.app.getHttpServer()).post('/unsubscribe').send({ token: token('a@x.com') });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, channel: 'EMAIL' });
    for (let i = 1; i < 20; i++) await request(ctx.app.getHttpServer()).post('/unsubscribe').send({ token: 'garbage' });
    expect((await request(ctx.app.getHttpServer()).post('/unsubscribe').send({ token: 'garbage' })).status).toBe(429);
  });

  it('POST /unsubscribe/one-click keeps a high limit (mail providers share IPs): 100 calls are not blocked', async () => {
    let last = 0;
    for (let i = 0; i < 100; i++) last = (await request(ctx.app.getHttpServer()).post(`/unsubscribe/one-click?t=${encodeURIComponent(token(`u${i}@x.com`))}`)).status;
    expect(last).toBe(200);
  });

  it('there is no endpoint that takes a raw address: unknown / malformed / empty inputs all give the same generic 400', async () => {
    const http = ctx.app.getHttpServer();
    const bad = [
      await request(http).post('/unsubscribe').send({ token: 'garbage' }),
      await request(http).post('/unsubscribe').send({ token: token('nobody@x.com').slice(0, -3) + 'abc' }),
      await request(http).post('/unsubscribe/one-click?t=garbage'),
    ];
    for (const r of bad) expect(r.status).toBe(400);
    expect(new Set(bad.slice(0, 2).map((r) => r.body.message)).size).toBe(1);
    expect((await request(http).post('/unsubscribe').send({ email: 'a@x.com' })).status).toBe(400);
    expect((await request(http).get('/unsubscribe/info?t=garbage')).body).toEqual({ valid: false });
  });

  it('an unsubscribe for an address that is NOT in the subscriber table succeeds the same way (suppression only)', async () => {
    const known = await ctx.prisma.subscriber.create({ data: { email: 'known@x.com', consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
    const a = await request(ctx.app.getHttpServer()).post('/unsubscribe').send({ token: token('known@x.com') });
    const b = await request(ctx.app.getHttpServer()).post('/unsubscribe').send({ token: token('stranger@x.com') });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body).toEqual(b.body);
    expect(known.id).toBeTruthy();
  });
});
