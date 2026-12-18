// SIMULATED persistence (in-memory Prisma fake). Verifies the DECISIONS of the unknown-outcome resolution workflow:
// explicit evidence, explicit duplicate-risk confirmation, actor + reason + previous state in the append-only history,
// stale / concurrent resolutions, claim-ownership refusal, and that bulk retry never touches unknown rows.
// NOT proven here: real row locking / transaction isolation (needs PostgreSQL).
import { createFakePrisma } from '../../../test/helpers/fake-prisma';
import { MarketingConsentService } from './marketing-consent.service';
import { NewsletterDispatcher } from './newsletter.dispatcher';
import { NewsletterService } from './newsletter.service';
import { UnknownOutcomeError } from './messaging.service';

const SECRET = 's'.repeat(40);
const ENV: Record<string, string> = { NEWSLETTER_UNSUBSCRIBE_SECRET: SECRET, WEB_APP_URL: 'https://shop.example', API_PUBLIC_URL: 'https://api.example' };
let tokenSeq = 0;

function setup() {
  const prisma = createFakePrisma();
  const audit = { record: jest.fn(() => Promise.resolve()) };
  const config: any = { get: (k: string) => ENV[k] };
  const consent = new MarketingConsentService(prisma, config, audit as any);
  const send = jest.fn((..._a: any[]) => Promise.resolve({ providerMessageId: '<m1@provider>' }));
  const messaging: any = { isConfigured: () => true, notConfiguredReason: () => 'not configured', send };
  const dispatcher = new NewsletterDispatcher(prisma, messaging, consent);
  jest.spyOn(dispatcher as any, 'kick').mockImplementation(() => undefined);
  const newsletter = new NewsletterService(prisma, messaging, dispatcher as any, consent, audit as any);
  const rec = (target: string) => prisma.newsletterRecipient.rows.find((r: any) => r.target === target);
  const events = (recipientId: string) => prisma.newsletterRecipientEvent.rows.filter((e: any) => e.recipientId === recipientId);
  const lastEventId = (recipientId: string) => String(events(recipientId).slice(-1)[0].id);
  /** one opted-in contact, campaign created through the service, provider answer lost (UNKNOWN_OUTCOME recorded by the dispatcher) */
  const unknown = async (key = 'key-unknown-1', email = 'a@x.com') => {
    await prisma.subscriber.create({ data: { email, consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
    const c: any = await newsletter.createCampaign({ channel: 'EMAIL', subject: 'Hi', body: '<p>Hello there</p>', idempotencyKey: key, audience: { type: 'contacts', allMatching: true } } as any, 'admin-1');
    const batch = prisma.newsletterRecipient.rows.filter((r: any) => r.campaignId === c.id && r.status === 'PENDING').map((r: any) => {
      r.status = 'SENDING'; r.attempts = 1; r.claimToken = `tok-${++tokenSeq}`; r.handoffAt = null; r.lockedAt = new Date();
      return { id: r.id, campaignId: r.campaignId, target: r.target, subscriberId: r.subscriberId, attempts: 1, claimToken: r.claimToken };
    });
    send.mockRejectedValueOnce(new UnknownOutcomeError('Email failed: ETIMEDOUT'));
    await (dispatcher as any).process(batch);
    const r = rec(email);
    return { c, r, claim: () => {
      const rows = prisma.newsletterRecipient.rows.filter((x: any) => x.campaignId === c.id && x.status === 'PENDING');
      return rows.map((x: any) => { x.status = 'SENDING'; x.attempts = 1; x.claimToken = `tok-${++tokenSeq}`; x.handoffAt = null; x.lockedAt = new Date();
        return { id: x.id, campaignId: x.campaignId, target: x.target, subscriberId: x.subscriberId, attempts: 1, claimToken: x.claimToken }; });
    } };
  };
  return { prisma, audit, newsletter, send, rec, events, lastEventId, unknown, dispatcher };
}
const rejects = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e as any; } throw new Error('expected rejection'); };
const REASON = 'Provider log shows the message was accepted at 10:04';

describe('unknown outcome: precondition (what the dispatcher records)', () => {
  it('a lost provider answer leaves FAILED + outcomeUnknown with an UNKNOWN_OUTCOME event, and is never retried by the default bulk retry', async () => {
    const { unknown, newsletter, events } = setup();
    const { c, r } = await unknown();
    expect(r).toMatchObject({ status: 'FAILED', outcomeUnknown: true, claimToken: null });
    expect(events(r.id).map((e: any) => e.type)).toContain('UNKNOWN_OUTCOME');
    expect(await newsletter.retryFailed(c.id)).toEqual({ requeued: 0 });
    expect(r.status).toBe('FAILED');
  });
});

describe('resolveUnknownOutcome', () => {
  it('CONFIRMED_SENT: becomes SENT, is never sent again, and the event holds actor, reason, previous state and decision', async () => {
    const { unknown, newsletter, events, lastEventId, audit, send, prisma } = setup();
    const { c, r } = await unknown();
    const out = await newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'CONFIRMED_SENT', reason: REASON, expectedEventId: lastEventId(r.id), providerMessageId: '<abc@provider>' }, 'admin-7');
    expect(out).toMatchObject({ ok: true, decision: 'CONFIRMED_SENT', status: 'SENT' });
    expect(r).toMatchObject({ status: 'SENT', outcomeUnknown: false, claimToken: null, failureReason: null, providerMessageId: '<abc@provider>', sentAt: null });
    const ev = events(r.id).slice(-1)[0];
    expect(ev).toMatchObject({ type: 'RESOLVED_SENT', fromStatus: 'FAILED', toStatus: 'SENT', actorId: 'admin-7', providerMessageId: '<abc@provider>' });
    expect(ev.reason).toContain(REASON);
    expect(ev.reason).toContain('previous state: UNKNOWN_OUTCOME');
    expect(send).toHaveBeenCalledTimes(1);                               // only the original attempt
    expect(await newsletter.retryFailed(c.id, true)).toEqual({ requeued: 0 }); // a SENT row is never re-queued
    expect(prisma.newsletterCampaign.rows.find((x: any) => x.id === c.id)).toMatchObject({ sentCount: 1, failedCount: 0, status: 'COMPLETED' });
    const a = (audit.record.mock.calls as any[]).map((x) => x[0]).find((x) => x.action === 'newsletter.recipient.unknown_outcome.resolved_sent');
    expect(a).toMatchObject({ actorId: 'admin-7', entityId: r.id, before: { status: 'FAILED', outcomeUnknown: true }, after: { status: 'SENT', decision: 'CONFIRMED_SENT' } });
  });

  it('CONFIRMED_NOT_SENT: becomes an ordinary FAILED recipient (outcome known) that the normal retry may re-queue', async () => {
    const { unknown, newsletter, events, lastEventId } = setup();
    const { c, r } = await unknown();
    await newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'CONFIRMED_NOT_SENT', reason: 'Provider has no record of this message', expectedEventId: lastEventId(r.id) }, 'admin-7');
    expect(r).toMatchObject({ status: 'FAILED', outcomeUnknown: false });
    expect(events(r.id).slice(-1)[0]).toMatchObject({ type: 'RESOLVED_NOT_SENT', toStatus: 'FAILED', actorId: 'admin-7' });
    expect(await newsletter.retryFailed(c.id, false, 'admin-8')).toEqual({ requeued: 1 });
    expect(r).toMatchObject({ status: 'PENDING', attempts: 0 });
    expect(events(r.id).slice(-1)[0]).toMatchObject({ type: 'RETRIED', actorId: 'admin-8' });
  });

  it('RETRY_AT_OWN_RISK needs confirmDuplicateRisk === true; without it nothing changes', async () => {
    const { unknown, newsletter, events, lastEventId } = setup();
    const { c, r } = await unknown();
    const before = events(r.id).length;
    for (const confirm of [undefined, false] as const) {
      const e = await rejects(newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'RETRY_AT_OWN_RISK', reason: REASON, expectedEventId: lastEventId(r.id), confirmDuplicateRisk: confirm }, 'admin-7'));
      expect(e.status).toBe(400);
    }
    expect(r).toMatchObject({ status: 'FAILED', outcomeUnknown: true });
    expect(events(r.id)).toHaveLength(before);
  });

  it('RETRY_AT_OWN_RISK with confirmation: PENDING again, audited as a deliberate duplicate-risk retry, then claimed with a NEW token and sent once', async () => {
    const { unknown, newsletter, events, lastEventId, send, audit, dispatcher } = setup();
    const { c, r, claim } = await unknown();
    const oldToken = r.claimToken;
    const out = await newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'RETRY_AT_OWN_RISK', reason: 'No evidence either way; owner accepts a possible duplicate', expectedEventId: lastEventId(r.id), confirmDuplicateRisk: true }, 'admin-7');
    expect(out.status).toBe('PENDING');
    expect(r).toMatchObject({ status: 'PENDING', outcomeUnknown: false, claimToken: null, handoffAt: null, attempts: 0 });
    const ev = events(r.id).slice(-1)[0];
    expect(ev).toMatchObject({ type: 'RETRIED', fromStatus: 'FAILED', toStatus: 'PENDING', actorId: 'admin-7' });
    expect(ev.reason).toContain('duplicate risk confirmed');
    expect(ev.reason).toContain('previous state: UNKNOWN_OUTCOME');
    expect((audit.record.mock.calls as any[]).some((x) => x[0].action === 'newsletter.recipient.unknown_outcome.retried' && x[0].after.duplicateRiskConfirmed === true)).toBe(true);
    const batch = claim();
    expect(batch[0].claimToken).not.toBe(oldToken);
    await (dispatcher as any).process(batch);
    expect(send).toHaveBeenCalledTimes(2);
    expect(r.status).toBe('SENT');
  });

  it('a stale screen (history moved on since the admin opened it) is refused with 409 and changes nothing', async () => {
    const { unknown, newsletter, events, lastEventId } = setup();
    const { c, r } = await unknown();
    const seen = lastEventId(r.id);
    await newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'CONFIRMED_NOT_SENT', reason: 'Provider has no record of it', expectedEventId: seen }, 'admin-1');
    const n = events(r.id).length;
    const e = await rejects(newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'CONFIRMED_SENT', reason: REASON, expectedEventId: seen }, 'admin-2'));
    expect(e.status).toBe(409);
    expect(events(r.id)).toHaveLength(n);
    expect(r).toMatchObject({ status: 'FAILED', outcomeUnknown: false });
  });

  it('a wrong expectedEventId on a still-unknown row is refused (409): the admin must review the current history', async () => {
    const { unknown, newsletter, lastEventId } = setup();
    const { c, r } = await unknown();
    const wrong = String(Number(lastEventId(r.id)) - 1);
    const e = await rejects(newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'CONFIRMED_SENT', reason: REASON, expectedEventId: wrong }, 'admin-1'));
    expect(e.status).toBe(409);
    expect(r.outcomeUnknown).toBe(true);
  });

  it('two administrators resolving at once: exactly one wins, the other gets 409, one resolution event exists', async () => {
    const { unknown, newsletter, events, lastEventId } = setup();
    const { c, r } = await unknown();
    const id = lastEventId(r.id);
    const results = await Promise.allSettled([
      newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'CONFIRMED_SENT', reason: REASON, expectedEventId: id }, 'admin-A'),
      newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'RETRY_AT_OWN_RISK', reason: REASON, expectedEventId: id, confirmDuplicateRisk: true }, 'admin-B'),
    ]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    expect((lost.reason as any).status).toBe(409);
    expect(events(r.id).filter((e: any) => ['RESOLVED_SENT', 'RESOLVED_NOT_SENT', 'RETRIED'].includes(e.type))).toHaveLength(1);
  });

  it('claim ownership: a row that a worker owns (claim token set) can never be resolved, and nothing is written', async () => {
    const { unknown, newsletter, events, lastEventId } = setup();
    const { c, r } = await unknown();
    const id = lastEventId(r.id);
    r.claimToken = 'tok-owned';                       // anomalous: an owner exists
    const n = events(r.id).length;
    const e = await rejects(newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'CONFIRMED_SENT', reason: REASON, expectedEventId: id }, 'admin-1'));
    expect(e.status).toBe(409);
    expect(r).toMatchObject({ status: 'FAILED', outcomeUnknown: true, claimToken: 'tok-owned' });
    expect(events(r.id)).toHaveLength(n);
  });

  it('recipient state validation: only FAILED + outcomeUnknown rows qualify (SENT, PENDING, SENDING, plain FAILED are 409)', async () => {
    const { unknown, newsletter, lastEventId } = setup();
    const { c, r } = await unknown();
    const id = lastEventId(r.id);
    for (const patch of [{ status: 'SENT' }, { status: 'PENDING' }, { status: 'SENDING' }, { outcomeUnknown: false }]) {
      const saved = { status: r.status, outcomeUnknown: r.outcomeUnknown };
      Object.assign(r, patch);
      const e = await rejects(newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'CONFIRMED_SENT', reason: REASON, expectedEventId: id }, 'admin-1'));
      expect(e.status).toBe(409);
      Object.assign(r, saved);
    }
  });

  it('the recipient must belong to the campaign in the URL (404 otherwise)', async () => {
    const { unknown, newsletter, lastEventId, prisma } = setup();
    const { r } = await unknown();
    const other = await prisma.newsletterCampaign.create({ data: { channel: 'EMAIL', subject: 'x', body: 'x', idempotencyKey: 'other-key-0001' } });
    const e = await rejects(newsletter.resolveUnknownOutcome(other.id, r.id, { decision: 'CONFIRMED_SENT', reason: REASON, expectedEventId: lastEventId(r.id) }, 'admin-1'));
    expect(e.status).toBe(404);
  });

  it('input validation: reason >= 10 chars, an acting admin, a valid cursor and a known decision are all required', async () => {
    const { unknown, newsletter, lastEventId } = setup();
    const { c, r } = await unknown();
    const id = lastEventId(r.id);
    expect((await rejects(newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'CONFIRMED_SENT', reason: 'short', expectedEventId: id }, 'a'))).status).toBe(400);
    expect((await rejects(newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'CONFIRMED_SENT', reason: REASON, expectedEventId: id }, null))).status).toBe(403);
    expect((await rejects(newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'CONFIRMED_SENT', reason: REASON, expectedEventId: 'abc' }, 'a'))).status).toBe(400);
    expect((await rejects(newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'DELETE' as any, reason: REASON, expectedEventId: id }, 'a'))).status).toBe(400);
    expect(r).toMatchObject({ status: 'FAILED', outcomeUnknown: true });
  });

  it('a retry-at-own-risk is refused when the channel cannot send (no silent state change)', async () => {
    const s = setup();
    const { c, r } = await s.unknown();
    (s.newsletter as any).messaging.isConfigured = () => false;
    const e = await rejects(s.newsletter.resolveUnknownOutcome(c.id, r.id, { decision: 'RETRY_AT_OWN_RISK', reason: REASON, expectedEventId: s.lastEventId(r.id), confirmDuplicateRisk: true }, 'admin-1'));
    expect(e.status).toBe(400);
    expect(r).toMatchObject({ status: 'FAILED', outcomeUnknown: true });
  });
});

describe('administrative retry audit', () => {
  it('bulk retry of plain FAILED rows writes one RETRIED event per row with the acting admin, plus one audit entry', async () => {
    const { unknown, newsletter, events, audit } = setup();
    const { c, r } = await unknown();
    r.outcomeUnknown = false;                           // a definite failure
    expect(await newsletter.retryFailed(c.id, false, 'admin-9')).toEqual({ requeued: 1 });
    expect(events(r.id).filter((e: any) => e.type === 'RETRIED')).toEqual([expect.objectContaining({ actorId: 'admin-9', fromStatus: 'FAILED', toStatus: 'PENDING' })]);
    expect((audit.record.mock.calls as any[]).some((x) => x[0].action === 'newsletter.campaign.retry_failed' && x[0].actorId === 'admin-9' && x[0].after.requeued === 1)).toBe(true);
  });
});
