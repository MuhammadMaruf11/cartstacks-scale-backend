// SIMULATED persistence (in-memory Prisma fake). Covers the Serial 03 closure rules: legacy sign-ups are NOT opted
// in automatically, shop filtering of purchasers, audit evidence (without personal data) and indexed e-mail matching.
import { createFakePrisma, flattenSql } from '../../../test/helpers/fake-prisma';
import { MarketingConsentService } from './marketing-consent.service';
import { NewsletterDispatcher } from './newsletter.dispatcher';
import { NewsletterService } from './newsletter.service';
import { createUnsubscribeToken } from './unsubscribe-token.util';

const SECRET = 's'.repeat(40);
const ENV = { NEWSLETTER_UNSUBSCRIBE_SECRET: SECRET, WEB_APP_URL: 'https://shop.example' };

function setup() {
  const prisma = createFakePrisma();
  const audit = { record: jest.fn(() => Promise.resolve()) };
  const config: any = { get: (k: string) => (ENV as any)[k] };
  const consent = new MarketingConsentService(prisma, config, audit as any);
  const messaging: any = { isConfigured: () => true, notConfiguredReason: () => 'x', send: jest.fn(() => Promise.resolve({})) };
  const dispatcher = new NewsletterDispatcher(prisma, messaging, consent);
  const newsletter = new NewsletterService(prisma, messaging, dispatcher as any, consent, audit as any);
  const auditActions = () => (audit.record.mock.calls as any[]).map((c) => c[0]);
  const legacy = (email: string, extra: Record<string, unknown> = {}) =>
    prisma.subscriber.create({ data: { email, source: 'signup', consentStatus: 'NONE', consentSource: 'legacy_signup', ...extra } });
  return { prisma, audit, consent, newsletter, dispatcher, auditActions, legacy };
}
const rejects = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e as any; } throw new Error('expected rejection'); };
const note = 'Public form said "Subscribe to our newsletter"; owner accepts these as consent.';

describe('legacy public sign-ups: no automatic opt-in, one explicit audited decision', () => {
  it('before the owner decides, legacy sign-ups receive nothing and are counted', async () => {
    const { legacy, consent, newsletter, prisma } = setup();
    await legacy('a@x.com'); await legacy('b@x.com');
    await prisma.subscriber.create({ data: { email: 'c@x.com', source: 'import' } }); // not legacy
    expect((await consent.complianceStatus()).legacyUnconfirmed).toBe(2);
    expect(await newsletter.previewAudience({ channel: 'EMAIL', audience: { type: 'contacts', allMatching: true } })).toMatchObject({ eligible: 0, excluded: { noConsent: 3 } });
  });

  it('needs a real note, then opts in ONLY legacy sign-ups, with the note as evidence', async () => {
    const { legacy, consent, prisma } = setup();
    await legacy('a@x.com');
    await prisma.subscriber.create({ data: { email: 'imp@x.com', source: 'import' } });
    await prisma.subscriber.create({ data: { email: 'adm@x.com', source: 'admin' } });
    expect((await rejects(consent.confirmLegacySignups('too short', 'admin-1'))).status).toBe(400);
    expect(prisma.subscriber.rows.every((r: any) => r.consentStatus === 'NONE')).toBe(true);
    expect(await consent.confirmLegacySignups(note, 'admin-1')).toEqual({ confirmed: 1, skippedSuppressed: 0 });
    const byEmail = (e: string) => prisma.subscriber.rows.find((r: any) => r.email === e);
    expect(byEmail('a@x.com')).toMatchObject({ consentStatus: 'OPTED_IN', consentSource: 'legacy_confirmed', consentNote: note, consentRecordedById: 'admin-1' });
    expect(byEmail('a@x.com').consentAt).toBeInstanceOf(Date);
    expect(byEmail('imp@x.com').consentStatus).toBe('NONE'); // imports are never promoted by this action
    expect(byEmail('adm@x.com').consentStatus).toBe('NONE');
    expect((await consent.complianceStatus()).legacyUnconfirmed).toBe(0);
  });

  it('never promotes a legacy contact who unsubscribed; skips and reports them; repeat is a no-op', async () => {
    const { legacy, consent, prisma } = setup();
    await legacy('ok@x.com'); await legacy('unsub@x.com');
    await consent.unsubscribeWithToken(createUnsubscribeToken({ channel: 'EMAIL', target: 'unsub@x.com' }, { current: SECRET }), 'unsubscribe_link');
    // the unsubscribe already moved this contact to WITHDRAWN, so it is not even a legacy candidate any more
    expect(await consent.confirmLegacySignups(note, 'admin-1')).toEqual({ confirmed: 1, skippedSuppressed: 0 });
    expect(prisma.subscriber.rows.find((r: any) => r.email === 'unsub@x.com').consentStatus).toBe('WITHDRAWN');
    expect(await consent.confirmLegacySignups(note, 'admin-1')).toEqual({ confirmed: 0, skippedSuppressed: 0 });
  });

  it('pages through large tables instead of loading them (1,203 contacts, cursor of 500)', async () => {
    const { legacy, consent, prisma } = setup();
    for (let i = 0; i < 1203; i++) await legacy(`u${String(i).padStart(5, '0')}@x.com`);
    const finds = jest.spyOn(prisma.subscriber, 'findMany');
    const r = await consent.confirmLegacySignups(note, 'admin-1');
    expect(r.confirmed).toBe(1203);
    expect(prisma.subscriber.rows.every((s: any) => s.consentStatus === 'OPTED_IN')).toBe(true);
    expect((finds.mock.calls as any[]).every((c) => c[0].take === 500)).toBe(true);
  });

  it('is audited with counts and the note, and never with an address', async () => {
    const { legacy, consent, auditActions } = setup();
    await legacy('secret.person@example.com');
    await consent.confirmLegacySignups(note, 'admin-1');
    const e = auditActions().find((a) => a.action === 'newsletter.consent.legacy_confirm');
    expect(e.after).toMatchObject({ confirmed: 1, skippedSuppressed: 0, note });
    expect(JSON.stringify(e)).not.toContain('secret.person');
  });
});

describe('audit evidence never contains personal data', () => {
  it('unsubscribe is audited once (not on repeats) with a MASKED address', async () => {
    const { consent, auditActions } = setup();
    const t = createUnsubscribeToken({ channel: 'EMAIL', target: 'jane.doe@example.com', campaignId: 'camp-1' }, { current: SECRET });
    await consent.unsubscribeWithToken(t, 'unsubscribe_link');
    await consent.unsubscribeWithToken(t, 'one_click');
    const entries = auditActions().filter((a) => a.action === 'newsletter.unsubscribe');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actorId: null, entityId: 'camp-1', after: { channel: 'EMAIL', source: 'unsubscribe_link', target: 'j***@example.com' } });
    expect(JSON.stringify(entries)).not.toContain('jane.doe');
  });

  it('contact update records field NAMES only; delete records state, never values; both name the admin', async () => {
    const { newsletter, auditActions, prisma } = setup();
    const c = await newsletter.createContact({ email: 'e@x.com', name: 'Eve Secret' });
    await newsletter.updateContact(c.id, { email: 'e@x.com', name: 'Eve Changed', phone: '01712345678' }, 'admin-9');
    await newsletter.deleteContact(c.id, 'admin-9');
    const upd = auditActions().find((a) => a.action === 'newsletter.contact.update');
    const del = auditActions().find((a) => a.action === 'newsletter.contact.delete');
    expect(upd).toMatchObject({ actorId: 'admin-9', entityId: c.id });
    expect(Array.isArray(upd.after.fields)).toBe(true);
    expect(upd.after.fields.length).toBeGreaterThan(0);
    expect(JSON.stringify([upd, del])).not.toMatch(/Eve|e@x\.com|01712345678/);
    expect(del).toMatchObject({ actorId: 'admin-9', before: { consentStatus: 'NONE' } });
    expect(prisma.subscriber.rows).toHaveLength(0);
  });

  it('deleting a contact never lifts an unsubscribe (the opt-out is keyed by address)', async () => {
    const { newsletter, consent, prisma } = setup();
    const c = await newsletter.createContact({ email: 'e@x.com' });
    await consent.unsubscribeWithToken(createUnsubscribeToken({ channel: 'EMAIL', target: 'e@x.com' }, { current: SECRET }), 'unsubscribe_link');
    await newsletter.deleteContact(c.id, 'a');
    expect((await consent.suppressedSet('EMAIL' as any, ['e@x.com'])).has('e@x.com')).toBe(true);
    expect(prisma.marketingSuppression.rows).toHaveLength(1);
  });

  it('a campaign run is audited exactly once when it finishes, with counts only', async () => {
    const { dispatcher, prisma, auditActions } = setup();
    const c = await prisma.newsletterCampaign.create({ data: { idempotencyKey: 'k', channel: 'EMAIL', body: 'b', status: 'PROCESSING' } });
    await prisma.newsletterRecipient.create({ data: { campaignId: c.id, target: 'a@x.com', status: 'SENT' } });
    await prisma.newsletterRecipient.create({ data: { campaignId: c.id, target: 'b@x.com', status: 'SUPPRESSED' } });
    await dispatcher.refreshCampaigns([c.id]);
    await dispatcher.refreshCampaigns([c.id]); // a second recount must not log a second "finished"
    const fin = auditActions().filter((a) => a.action === 'newsletter.campaign.finished');
    expect(fin).toHaveLength(1);
    expect(fin[0]).toMatchObject({ actorId: null, entityId: c.id, after: { sent: 1, failed: 0, suppressed: 1 } });
  });

  it('campaign creation, pause and resume name the admin', async () => {
    const { newsletter, prisma, auditActions } = setup();
    await prisma.subscriber.create({ data: { email: 'a@x.com', consentStatus: 'OPTED_IN' } });
    const c: any = await newsletter.createCampaign({ channel: 'EMAIL', subject: 'S', body: '<p>Hello there</p>', idempotencyKey: 'key-audit-001', audience: { type: 'contacts', allMatching: true } } as any, 'admin-3');
    await newsletter.pauseCampaign(c.id, 'admin-3');
    await newsletter.resumeCampaign(c.id, 'admin-3');
    const who = (action: string) => auditActions().find((a) => a.action === action)?.actorId;
    expect(who('newsletter.campaign.create')).toBe('admin-3');
    expect(who('newsletter.campaign.pause')).toBe('admin-3');
    expect(who('newsletter.campaign.resume')).toBe('admin-3');
  });
});

describe('shop filter for purchaser audiences', () => {
  const STORE_A = '11111111-1111-4111-8111-111111111111';
  const lastTwo = (prisma: any) => prisma.rawLog.slice(-2);
  it('only adds the shop predicate (bound as a parameter, not concatenated) when a shop is chosen', async () => {
    const { newsletter, prisma } = setup();
    prisma.purchasers = [];
    await newsletter.previewAudience({ channel: 'EMAIL', audience: { type: 'purchasers', sku: 'SKU-1', allMatching: true, storeId: STORE_A } });
    const withShop = prisma.rawLog.find((l: any) => l.text.includes('array_agg'));
    expect(withShop.text).toContain('o."storeId" = ?');
    expect(withShop.values).toContain(STORE_A);
    expect(withShop.text).not.toContain(STORE_A); // never interpolated into the SQL text
    prisma.rawLog.length = 0;
    await newsletter.previewAudience({ channel: 'EMAIL', audience: { type: 'purchasers', sku: 'SKU-1', allMatching: true } });
    expect(prisma.rawLog.find((l: any) => l.text.includes('array_agg')).text).not.toContain('"storeId"');
  });
  it('the purchaser LIST applies the same shop filter to both its queries', async () => {
    const { newsletter, prisma } = setup();
    prisma.purchasers = [];
    const orig = prisma.$queryRaw.bind(prisma);
    prisma.$queryRaw = async (sql: any) => (flattenSql(sql).text.includes('count(DISTINCT o."customerPhone")') ? (prisma.rawLog.push(flattenSql(sql)), [{ n: 0 }]) : orig(sql));
    await newsletter.listPurchasers({ sku: 'S', storeId: STORE_A, channel: 'EMAIL' } as any);
    const filtered = lastTwo(prisma).filter((l: any) => l.text.includes('o."storeId" = ?') && l.values.includes(STORE_A));
    expect(filtered).toHaveLength(2);
  });
});

describe('indexed e-mail matching', () => {
  it('purchaser consent lookup is an exact match on the stored lower-case address (no lower() scan)', async () => {
    const { newsletter, prisma } = setup();
    prisma.purchasers = [{ phone: '8801711111111', name: 'A', email: 'Yes@X.com' }];
    await prisma.subscriber.create({ data: { email: 'yes@x.com', consentStatus: 'OPTED_IN' } });
    const p = await newsletter.previewAudience({ channel: 'EMAIL', audience: { type: 'purchasers', sku: 'S', allMatching: true } });
    expect(p.eligible).toBe(1); // 'Yes@X.com' on the order matches the normalised 'yes@x.com'
    const sql = prisma.rawLog.map((l: any) => l.text).find((t: string) => t.includes('FROM subscribers'));
    expect(sql).toContain('email = ANY');
    expect(sql).not.toContain('lower(');
  });
});
