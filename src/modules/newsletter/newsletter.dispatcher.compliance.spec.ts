// SIMULATED persistence (in-memory Prisma fake) + a fake MessagingService. Verifies the dispatcher's DECISIONS:
// what it refuses to send at send time, what it records for each provider outcome, and how counters/pause behave.
// NOT covered here (needs real PostgreSQL, see scripts/newsletter/verify-dispatcher-claim.mjs): the atomic claim
// (FOR UPDATE SKIP LOCKED), stale-lock recovery SQL and the "hand paused rows back" SQL.
import { createFakePrisma } from '../../../test/helpers/fake-prisma';
import { MarketingConsentService } from './marketing-consent.service';
import { NewsletterDispatcher } from './newsletter.dispatcher';
import { NewsletterService } from './newsletter.service';
import { PermanentSendError, ProviderAuthError, UnknownOutcomeError } from './messaging.service';
import { createUnsubscribeToken, verifyUnsubscribeToken } from './unsubscribe-token.util';

let tokenSeq = 0;
const SECRET = 's'.repeat(40);
const ENV: Record<string, string> = { NEWSLETTER_UNSUBSCRIBE_SECRET: SECRET, WEB_APP_URL: 'https://shop.example', API_PUBLIC_URL: 'https://api.example' };

function setup(env: Record<string, string> = ENV) {
  const prisma = createFakePrisma();
  const audit = { record: jest.fn(() => Promise.resolve()) };
  const config: any = { get: (k: string) => env[k] };
  const consent = new MarketingConsentService(prisma, config, audit as any);
  const send = jest.fn((..._a: any[]) => Promise.resolve({ providerMessageId: '<m1@provider>' }));
  const messaging: any = { isConfigured: () => true, notConfiguredReason: () => 'not configured', send };
  const dispatcher = new NewsletterDispatcher(prisma, messaging, consent);
  // no background tick while a test runs (kick() would race with the explicit claim/process calls); tests still assert kick was requested
  jest.spyOn(dispatcher as any, 'kick').mockImplementation(() => undefined);
  const newsletter = new NewsletterService(prisma, messaging, dispatcher as any, consent, audit as any);
  const optedIn = (email: string) => prisma.subscriber.create({ data: { email, consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
  /** creates a real campaign through the service, then simulates the dispatcher's atomic claim of its PENDING rows */
  const launch = async (key = 'key-0000001') => {
    const c: any = await newsletter.createCampaign({ channel: 'EMAIL', subject: 'Hi', body: '<p>Hello there</p>', idempotencyKey: key, audience: { type: 'contacts', allMatching: true } } as any, 'admin-1');
    // simulates the atomic claim: SENDING, attempts, a FRESH unique claimToken and no hand-off mark (as the real SQL does)
    const claim = (attempts = 1) =>
      prisma.newsletterRecipient.rows.filter((r: any) => r.campaignId === c.id && r.status === 'PENDING').map((r: any) => {
        r.status = 'SENDING'; r.attempts = attempts; r.claimToken = `tok-${++tokenSeq}`; r.handoffAt = null; r.lockedAt = new Date();
        return { id: r.id, campaignId: r.campaignId, target: r.target, subscriberId: r.subscriberId, attempts, claimToken: r.claimToken };
      });
    return { c, claim };
  };
  const rec = (target: string) => prisma.newsletterRecipient.rows.find((r: any) => r.target === target);
  const run = (batch: any[]) => (dispatcher as any).process(batch);
  return { prisma, consent, dispatcher, newsletter, send, optedIn, launch, rec, run };
}
const tokenFor = (target: string) => createUnsubscribeToken({ channel: 'EMAIL', target }, { current: SECRET });

describe('send-time consent / suppression gate', () => {
  it('a contact who unsubscribes AFTER the campaign was created but BEFORE dispatch is never sent', async () => {
    const { consent, optedIn, launch, run, send, rec, prisma } = setup();
    await optedIn('stay@x.com'); await optedIn('leave@x.com');
    const { c, claim } = await launch();
    expect(prisma.newsletterRecipient.rows).toHaveLength(2); // both were in the snapshot
    await consent.unsubscribeWithToken(tokenFor('leave@x.com'), 'one_click');
    await run(claim());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toBe('stay@x.com');
    expect(rec('leave@x.com')).toMatchObject({ status: 'SUPPRESSED', lockedAt: null, nextAttemptAt: null });
    expect(rec('leave@x.com').failureReason).toContain('unsubscribed');
    expect(rec('stay@x.com').status).toBe('SENT');
    // suppressed is a deliberate outcome, not an error: the campaign still completes cleanly
    expect(prisma.newsletterCampaign.rows.find((x: any) => x.id === c.id)).toMatchObject({ status: 'COMPLETED', sentCount: 1, failedCount: 0 });
  });

  it('consent withdrawn by an admin between creation and dispatch is honoured', async () => {
    const { optedIn, launch, run, send, rec, prisma } = setup();
    const a = await optedIn('a@x.com');
    const { claim } = await launch();
    prisma.subscriber.rows.find((s: any) => s.id === a.id).consentStatus = 'WITHDRAWN';
    await run(claim());
    expect(send).not.toHaveBeenCalled();
    expect(rec('a@x.com').status).toBe('SUPPRESSED');
  });

  it('a contact deleted after creation is skipped, not sent', async () => {
    const { optedIn, launch, run, send, rec, prisma } = setup();
    const a = await optedIn('a@x.com');
    const { claim } = await launch();
    await prisma.subscriber.delete({ where: { id: a.id } });
    await run(claim());
    expect(send).not.toHaveBeenCalled();
    expect(rec('a@x.com').status).toBe('SKIPPED');
  });

  it('a recipient with no consent record (queued before this feature existed) is not sent', async () => {
    const { optedIn, launch, run, send, rec } = setup();
    await optedIn('a@x.com');
    const { claim } = await launch();
    const batch = claim().map((b: any) => ({ ...b, subscriberId: null }));
    await run(batch);
    expect(send).not.toHaveBeenCalled();
    expect(rec('a@x.com').status).toBe('SUPPRESSED');
  });

  it('every marketing email gets a personal unsubscribe link whose token verifies to that recipient and campaign', async () => {
    const { optedIn, launch, run, send, rec, prisma } = setup();
    await optedIn('a@x.com');
    const { c, claim } = await launch();
    await run(claim());
    const opts = send.mock.calls[0][4] as any;
    expect(opts.unsubscribe.pageUrl).toContain('https://shop.example/unsubscribe?t=');
    expect(opts.unsubscribe.oneClickUrl).toContain('https://api.example/v1/unsubscribe/one-click?t=');
    const token = decodeURIComponent(opts.unsubscribe.pageUrl.split('?t=')[1]);
    expect(verifyUnsubscribeToken(token, { current: SECRET })).toEqual({ channel: 'EMAIL', target: 'a@x.com', campaignId: c.id });
    expect(rec('a@x.com')).toMatchObject({ status: 'SENT', providerMessageId: '<m1@provider>', failureReason: null });
    expect(prisma.subscriber.rows[0].emailStatus).toBe('SENT');
  });

  it('if unsubscribe stops being configured, the email is NOT sent (retried later, then failed with the reason)', async () => {
    const env = { ...ENV };
    const { optedIn, launch, run, send, rec } = setup(env);
    await optedIn('a@x.com');
    const { claim } = await launch();
    delete env.NEWSLETTER_UNSUBSCRIBE_SECRET;
    await run(claim(1));
    expect(send).not.toHaveBeenCalled();
    expect(rec('a@x.com')).toMatchObject({ status: 'PENDING' });
    expect(rec('a@x.com').failureReason).toContain('NEWSLETTER_UNSUBSCRIBE_SECRET');
    rec('a@x.com').status = 'SENDING'; rec('a@x.com').claimToken = 'tok-manual';
    await run([{ id: rec('a@x.com').id, campaignId: rec('a@x.com').campaignId, target: 'a@x.com', subscriberId: rec('a@x.com').subscriberId, attempts: 3, claimToken: 'tok-manual' }]);
    expect(rec('a@x.com').status).toBe('FAILED');
  });

  it('a paused campaign\'s already-claimed rows are handed back, never sent', async () => {
    const { optedIn, launch, run, send, prisma } = setup();
    await optedIn('a@x.com');
    const { c, claim } = await launch();
    prisma.newsletterCampaign.rows.find((x: any) => x.id === c.id).status = 'PAUSED';
    await run(claim());
    expect(send).not.toHaveBeenCalled();
    // handed back through the token-checked release: PENDING, claim ended, the attempt returned
    expect(prisma.newsletterRecipient.rows[0]).toMatchObject({ status: 'PENDING', claimToken: null, lockedAt: null, attempts: 0 });
  });
});

describe('pause race: a pause that commits after the claim and after screening', () => {
  it('is caught by the per-group gate: rows go back to PENDING with their attempt returned, nothing is sent', async () => {
    const { optedIn, launch, run, send, dispatcher, prisma, rec } = setup();
    await optedIn('a@x.com'); await optedIn('b@x.com');
    const { c, claim } = await launch();
    const batch = claim();
    // the admin pauses exactly between screen() and the send of the group
    const realScreen = (dispatcher as any).screen.bind(dispatcher);
    jest.spyOn(dispatcher as any, 'screen').mockImplementation(async (...a: unknown[]) => {
      const out = await realScreen(...a);
      prisma.newsletterCampaign.rows.find((x: any) => x.id === c.id).status = 'PAUSED';
      return out;
    });
    await run(batch);
    expect(send).not.toHaveBeenCalled();
    for (const t of ['a@x.com', 'b@x.com']) expect(rec(t)).toMatchObject({ status: 'PENDING', claimToken: null, handoffAt: null, attempts: 0 });
    // (the SQL itself is exercised only by scripts/newsletter/verify-dispatcher-claim.mjs on PostgreSQL)
    expect(prisma.newsletterCampaign.rows.find((x: any) => x.id === c.id).status).toBe('PAUSED'); // stays paused, counters only
  });

  it('FAILS CLOSED: if the gate statement itself errors, nothing in the group is sent and the rows are handed back', async () => {
    const { optedIn, launch, run, send, rec, prisma } = setup();
    await optedIn('a@x.com');
    const { claim } = await launch();
    const orig = prisma.$queryRaw.bind(prisma);
    prisma.$queryRaw = async (sql: any) => {
      if (String((sql.s ?? sql.strings).join('?')).includes('newsletter:gate')) throw new Error('connection reset');
      return orig(sql);
    };
    await run(claim());
    expect(send).not.toHaveBeenCalled();
    expect(rec('a@x.com')).toMatchObject({ status: 'PENDING', claimToken: null, attempts: 0 });
  });

  it('when the campaign is NOT paused the gate lets every row through and each is sent once', async () => {
    const { optedIn, launch, run, send } = setup();
    await optedIn('a@x.com'); await optedIn('b@x.com');
    const { claim } = await launch();
    await run(claim());
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('provider outcomes are recorded accurately and never retried unsafely', () => {
  const one = async (fail: unknown, attempts = 1) => {
    const ctx = setup();
    await ctx.optedIn('a@x.com');
    const { claim } = await ctx.launch();
    ctx.send.mockImplementation(() => Promise.reject(fail));
    await ctx.run(claim(attempts));
    return { ...ctx, r: ctx.rec('a@x.com') };
  };

  it('PERMANENT failure: FAILED at once, no retry scheduled', async () => {
    const { r } = await one(new PermanentSendError('Email failed: 550 no such user'));
    expect(r).toMatchObject({ status: 'FAILED', outcomeUnknown: false, nextAttemptAt: null });
    expect(r.failureReason).toContain('550');
  });

  it('UNKNOWN outcome: FAILED + flagged unknown, never re-queued automatically, re-sent only on explicit request', async () => {
    const { r, newsletter, prisma } = await one(new UnknownOutcomeError('Email failed: ETIMEDOUT'));
    expect(r).toMatchObject({ status: 'FAILED', outcomeUnknown: true, nextAttemptAt: null });
    expect(r.failureReason).toContain('Not re-sent automatically');
    const campaignId = prisma.newsletterCampaign.rows[0].id;
    expect(await newsletter.retryFailed(campaignId)).toEqual({ requeued: 0 }); // default retry skips unknown outcomes
    expect(await newsletter.retryFailed(campaignId, true)).toEqual({ requeued: 1 }); // explicit confirmation only
  });

  it('TEMPORARY failure: retried with back-off, bounded to 3 attempts, then FAILED', async () => {
    const t0 = Date.now();
    const first = await one(new Error('Email failed: ECONNREFUSED'), 1);
    expect(first.r.status).toBe('PENDING');
    expect(first.r.nextAttemptAt.getTime() - t0).toBeGreaterThan(55_000);
    expect(first.r.nextAttemptAt.getTime() - t0).toBeLessThan(65_000);
    const second = await one(new Error('Email failed: ECONNREFUSED'), 2);
    expect(second.r.nextAttemptAt.getTime() - t0).toBeGreaterThan(295_000);
    const last = await one(new Error('Email failed: ECONNREFUSED'), 3);
    expect(last.r).toMatchObject({ status: 'FAILED', outcomeUnknown: false });
  });

  it('AUTH failure: slow retry (our credentials, not the recipient), bounded, with an actionable final reason', async () => {
    const t0 = Date.now();
    const first = await one(new ProviderAuthError('Email failed: Invalid login (check the SMTP username/password)'), 1);
    expect(first.r.status).toBe('PENDING');
    expect(first.r.nextAttemptAt.getTime() - t0).toBeGreaterThan(295_000); // >= 5 minutes, not 1
    const last = await one(new ProviderAuthError('Email failed: Invalid login'), 3);
    expect(last.r.status).toBe('FAILED');
    expect(last.r.failureReason).toContain('Fix the provider credentials');
    expect(last.r.outcomeUnknown).toBe(false); // safe to retry after the fix
  });

  it('a failed provider does not corrupt the campaign: counters are recounted from the rows', async () => {
    const { prisma } = await one(new PermanentSendError('x'));
    expect(prisma.newsletterCampaign.rows[0]).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', sentCount: 0, failedCount: 1 });
  });

  it('one recipient\'s bookkeeping failure does not stop the rest of the batch', async () => {
    const { optedIn, launch, run, rec, prisma } = setup();
    await optedIn('a@x.com'); await optedIn('b@x.com');
    const { claim } = await launch();
    const real = prisma.newsletterRecipient.updateMany.bind(prisma.newsletterRecipient);
    const a = rec('a@x.com');
    prisma.newsletterRecipient.updateMany = async (args: any) => { if (args.where.id === a.id) throw new Error('db blip'); return real(args); };
    await run(claim());
    expect(rec('b@x.com').status).toBe('SENT');
    expect(rec('a@x.com').status).toBe('SENDING'); // left for stale-lock recovery (reported unknown, never silently re-sent)
  });
});

describe('counters and campaign status', () => {
  const seed = async (statuses: string[], campaignStatus = 'PROCESSING') => {
    const { prisma, dispatcher } = setup();
    const c = await prisma.newsletterCampaign.create({ data: { idempotencyKey: 'k1', channel: 'EMAIL', body: 'b', status: campaignStatus } });
    for (const [i, s] of statuses.entries()) await prisma.newsletterRecipient.create({ data: { campaignId: c.id, target: `t${i}@x.com`, status: s } });
    await dispatcher.refreshCampaigns([c.id]);
    return prisma.newsletterCampaign.rows[0];
  };
  it('SENT + SUPPRESSED completes cleanly (a deliberate skip is not an error)', async () => {
    expect(await seed(['SENT', 'SUPPRESSED'])).toMatchObject({ status: 'COMPLETED', sentCount: 1, failedCount: 0 });
  });
  it('FAILED or SKIPPED make it COMPLETED_WITH_ERRORS', async () => {
    expect(await seed(['SENT', 'FAILED'])).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', failedCount: 1 });
    expect(await seed(['SKIPPED'])).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', failedCount: 1 });
  });
  it('open recipients keep it PROCESSING', async () => {
    expect(await seed(['SENT', 'PENDING'])).toMatchObject({ status: 'PROCESSING', sentCount: 1, completedAt: null });
    expect(await seed(['SENDING'])).toMatchObject({ status: 'PROCESSING' });
  });
  it('a PAUSED campaign stays PAUSED while its counters keep updating', async () => {
    expect(await seed(['SENT', 'PENDING'], 'PAUSED')).toMatchObject({ status: 'PAUSED', sentCount: 1 });
    expect(await seed(['SENT'], 'PAUSED')).toMatchObject({ status: 'PAUSED' }); // never auto-completes while paused
  });
});

describe('pause / resume / retry', () => {
  const make = async () => {
    const ctx = setup();
    await ctx.optedIn('a@x.com');
    const { c } = await ctx.launch();
    const row = () => ctx.prisma.newsletterCampaign.rows.find((x: any) => x.id === c.id);
    return { ...ctx, c, row };
  };
  it('pauses a running campaign, idempotently, and audits it', async () => {
    const { newsletter, row } = await make();
    expect(await newsletter.pauseCampaign(row().id, 'admin-1')).toEqual({ status: 'PAUSED' });
    expect(row().pausedAt).toBeInstanceOf(Date);
    expect(await newsletter.pauseCampaign(row().id)).toEqual({ status: 'PAUSED' });
  });
  it('only a running campaign can be paused and only a paused one resumed (409 otherwise)', async () => {
    const { newsletter, row } = await make();
    row().status = 'COMPLETED';
    const p = await (async () => { try { await newsletter.pauseCampaign(row().id); } catch (e) { return e as any; } })();
    expect(p.status).toBe(409);
    const r = await (async () => { try { await newsletter.resumeCampaign(row().id); } catch (e) { return e as any; } })();
    expect(r.status).toBe(409);
  });
  it('resume returns to PROCESSING, re-counts, and wakes the dispatcher', async () => {
    const { newsletter, row, dispatcher } = await make();
    const refresh = jest.spyOn(dispatcher, 'refreshCampaigns');
    const kick = jest.spyOn(dispatcher, 'kick');
    await newsletter.pauseCampaign(row().id);
    const out = await newsletter.resumeCampaign(row().id);
    expect(out.status).toBe('PROCESSING');
    expect(row().pausedAt).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(kick).toHaveBeenCalled();
  });
  it('resuming a campaign with nothing left to send settles it instead of leaving it "processing"', async () => {
    const { newsletter, row, prisma } = await make();
    await newsletter.pauseCampaign(row().id);
    prisma.newsletterRecipient.rows[0].status = 'SENT';
    expect((await newsletter.resumeCampaign(row().id)).status).toBe('COMPLETED');
  });
  it('retrying failed recipients on a paused campaign keeps it paused, and never re-queues SENT or SUPPRESSED', async () => {
    const { newsletter, row, prisma } = await make();
    const base = prisma.newsletterRecipient.rows[0];
    await prisma.newsletterRecipient.create({ data: { campaignId: row().id, target: 'sent@x.com', status: 'SENT' } });
    await prisma.newsletterRecipient.create({ data: { campaignId: row().id, target: 'sup@x.com', status: 'SUPPRESSED' } });
    base.status = 'FAILED';
    await newsletter.pauseCampaign(row().id);
    expect(await newsletter.retryFailed(row().id)).toEqual({ requeued: 1 });
    expect(row().status).toBe('PAUSED');
    expect(prisma.newsletterRecipient.rows.map((r: any) => r.status).sort()).toEqual(['PENDING', 'SENT', 'SUPPRESSED']);
  });
  it('creating the same campaign twice (same idempotency key) returns the same campaign and no duplicate recipients', async () => {
    const { launch, prisma } = setup();
    await prisma.subscriber.create({ data: { email: 'a@x.com', consentStatus: 'OPTED_IN' } });
    const a = await launch('same-key-0001');
    const b = await launch('same-key-0001');
    expect(b.c.id).toBe(a.c.id);
    expect(prisma.newsletterRecipient.rows).toHaveLength(1);
  });
});

describe('per-claim ownership: a stalled worker can never act on a row that was recovered or re-claimed', () => {
  const stale = (row: any) => { row.lockedAt = new Date(Date.now() - 10 * 60_000); };

  it('an old worker cannot pass the gate after stale recovery + a new worker re-claimed the recipient', async () => {
    const { optedIn, launch, run, send, rec, dispatcher } = setup();
    await optedIn('a@x.com');
    const { claim } = await launch();
    const oldBatch = claim();                              // worker 1 claims (token T1) and then stalls
    stale(rec('a@x.com'));
    await (dispatcher as any).failStaleSending();          // recovery: never handed over -> PENDING, T1 cleared
    expect(rec('a@x.com')).toMatchObject({ status: 'PENDING', claimToken: null, outcomeUnknown: false });
    const newBatch = claim();                              // worker 2 re-claims (token T2)
    expect(newBatch[0].claimToken).not.toBe(oldBatch[0].claimToken);

    await run(oldBatch);                                   // worker 1 wakes up
    expect(send).not.toHaveBeenCalled();
    expect(rec('a@x.com')).toMatchObject({ status: 'SENDING', claimToken: newBatch[0].claimToken, attempts: 1 }); // untouched

    await run(newBatch);                                   // worker 2 proceeds normally
    expect(send).toHaveBeenCalledTimes(1);
    expect(rec('a@x.com').status).toBe('SENT');
  });

  it('an old worker cannot overwrite the new owner\'s final status (taken over while inside the provider call)', async () => {
    const { optedIn, launch, run, send, rec, prisma } = setup();
    await optedIn('a@x.com');
    const { claim } = await launch();
    const oldBatch = claim();
    let newBatch: any[] = [];
    send.mockImplementationOnce(async () => {
      // while worker 1 is inside the provider call: recovery (unknown) -> admin retry -> worker 2 claims
      const row = rec('a@x.com');
      row.status = 'PENDING'; row.claimToken = null; row.handoffAt = null; row.outcomeUnknown = false;
      newBatch = claim();
      return { providerMessageId: '<m-old@provider>' };
    });
    send.mockResolvedValueOnce({ providerMessageId: '<m-new@provider>' });
    await run(oldBatch);
    // worker 1's SENT write was refused: nothing of it is recorded
    expect(rec('a@x.com')).toMatchObject({ status: 'SENDING', claimToken: newBatch[0].claimToken, providerMessageId: null, sentAt: null });
    expect(prisma.subscriber.rows[0].emailStatus).not.toBe('SENT');
    await run(newBatch);
    expect(rec('a@x.com')).toMatchObject({ status: 'SENT', providerMessageId: '<m-new@provider>' });
  });

  it('a hand-back with an old token cannot release a new claim (and the right token can)', async () => {
    const { optedIn, launch, rec, dispatcher } = setup();
    await optedIn('a@x.com');
    const { claim } = await launch();
    const oldBatch = claim();
    stale(rec('a@x.com'));
    await (dispatcher as any).failStaleSending();
    const newBatch = claim();
    await (dispatcher as any).release(oldBatch);
    expect(rec('a@x.com')).toMatchObject({ status: 'SENDING', claimToken: newBatch[0].claimToken, attempts: 1 });
    await (dispatcher as any).release(newBatch);
    expect(rec('a@x.com')).toMatchObject({ status: 'PENDING', claimToken: null, attempts: 0 });
  });

  it('stale recovery clears the token: handed-off rows become unknown, never-handed rows return to PENDING, fresh rows are left alone', async () => {
    const { optedIn, launch, rec, dispatcher } = setup();
    for (const e of ['handed@x.com', 'never@x.com', 'fresh@x.com']) await optedIn(e);
    const { claim } = await launch();
    claim();
    rec('handed@x.com').handoffAt = new Date(); stale(rec('handed@x.com'));
    stale(rec('never@x.com'));
    const freshToken = rec('fresh@x.com').claimToken;
    await (dispatcher as any).failStaleSending();
    expect(rec('handed@x.com')).toMatchObject({ status: 'FAILED', outcomeUnknown: true, claimToken: null });
    expect(rec('never@x.com')).toMatchObject({ status: 'PENDING', outcomeUnknown: false, claimToken: null, attempts: 0 });
    expect(rec('fresh@x.com')).toMatchObject({ status: 'SENDING', claimToken: freshToken });
  });

  it('a row claimed by a build that recorded no token is treated as possibly sent (unknown), never silently re-queued', async () => {
    const { optedIn, launch, rec, dispatcher } = setup();
    await optedIn('a@x.com');
    const { claim } = await launch();
    claim();
    Object.assign(rec('a@x.com'), { claimToken: null, handoffAt: null }); stale(rec('a@x.com'));
    await (dispatcher as any).failStaleSending();
    expect(rec('a@x.com')).toMatchObject({ status: 'FAILED', outcomeUnknown: true });
  });

  it('an explicit retry starts a NEW claim generation: the previous worker\'s batch can no longer send', async () => {
    const { optedIn, launch, run, send, rec, newsletter } = setup();
    await optedIn('a@x.com');
    const { c, claim } = await launch();
    send.mockRejectedValueOnce(new UnknownOutcomeError('Email failed: ETIMEDOUT'));
    const batch1 = claim();
    await run(batch1);
    expect(rec('a@x.com')).toMatchObject({ status: 'FAILED', outcomeUnknown: true, claimToken: null });
    expect(await newsletter.retryFailed(c.id, true)).toEqual({ requeued: 1 });
    expect(rec('a@x.com')).toMatchObject({ status: 'PENDING', claimToken: null, handoffAt: null });
    const batch2 = claim();
    expect(batch2[0].claimToken).not.toBe(batch1[0].claimToken);
    await run(batch1);                                     // the old generation: refused by the gate
    expect(send).toHaveBeenCalledTimes(1);
    expect(rec('a@x.com')).toMatchObject({ status: 'SENDING', claimToken: batch2[0].claimToken });
    await run(batch2);
    expect(send).toHaveBeenCalledTimes(2);
    expect(rec('a@x.com').status).toBe('SENT');
  });

  it('gate failure AND hand-back failure: nothing is sent, and the row is later re-queued as NOT sent (not an SMTP unknown)', async () => {
    const { optedIn, launch, run, send, rec, prisma, dispatcher } = setup();
    await optedIn('a@x.com');
    const { claim } = await launch();
    const orig = prisma.$queryRaw.bind(prisma);
    prisma.$queryRaw = async (sql: any) => {
      const t = String((sql.s ?? sql.strings).join('?'));
      if (t.includes('newsletter:gate') || t.includes('newsletter:release')) throw new Error('connection reset');
      return orig(sql);
    };
    await run(claim());
    expect(send).not.toHaveBeenCalled();
    expect(rec('a@x.com')).toMatchObject({ status: 'SENDING', handoffAt: null }); // never handed to the provider
    prisma.$queryRaw = orig;
    stale(rec('a@x.com'));
    await (dispatcher as any).failStaleSending();
    expect(rec('a@x.com')).toMatchObject({ status: 'PENDING', outcomeUnknown: false, claimToken: null });
  });

  it('pause release failure inside screen(): the paused row is never sent and is later re-queued as NOT sent', async () => {
    const { optedIn, launch, run, send, rec, prisma, dispatcher } = setup();
    await optedIn('a@x.com');
    const { c, claim } = await launch();
    prisma.newsletterCampaign.rows.find((x: any) => x.id === c.id).status = 'PAUSED';
    const orig = prisma.$queryRaw.bind(prisma);
    prisma.$queryRaw = async (sql: any) => {
      if (String((sql.s ?? sql.strings).join('?')).includes('newsletter:release')) throw new Error('db down');
      return orig(sql);
    };
    await run(claim());
    expect(send).not.toHaveBeenCalled();
    expect(rec('a@x.com')).toMatchObject({ status: 'SENDING', handoffAt: null });
    prisma.$queryRaw = orig;
    stale(rec('a@x.com'));
    await (dispatcher as any).failStaleSending();
    expect(rec('a@x.com')).toMatchObject({ status: 'PENDING', outcomeUnknown: false });
  });

  it('a row settled by the consent gate with a lost claim is left to its new owner', async () => {
    const { optedIn, launch, run, send, rec, prisma } = setup();
    const a = await optedIn('a@x.com');
    const { claim } = await launch();
    prisma.subscriber.rows.find((x: any) => x.id === a.id).consentStatus = 'WITHDRAWN';
    const batch = claim();
    rec('a@x.com').claimToken = 'someone-else';            // claim taken over before screening finishes
    await run(batch);
    expect(send).not.toHaveBeenCalled();
    expect(rec('a@x.com')).toMatchObject({ status: 'SENDING', claimToken: 'someone-else' }); // not overwritten
  });
});
