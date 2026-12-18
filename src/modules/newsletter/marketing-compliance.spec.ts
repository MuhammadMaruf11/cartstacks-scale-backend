// SIMULATED persistence: the real services run against an in-memory Prisma fake (test/helpers/fake-prisma.ts) that
// implements real where/unique/groupBy semantics. These tests verify BUSINESS RULES (consent, suppression, audience
// eligibility, import safety, unsubscribe). They do not prove SQL behaviour, locking or real SMTP delivery.
import { createFakePrisma, flattenSql } from '../../../test/helpers/fake-prisma';
import { SubscribersService } from '../subscribers/subscribers.service';
import { MarketingConsentService } from './marketing-consent.service';
import { NewsletterService } from './newsletter.service';
import { createUnsubscribeToken } from './unsubscribe-token.util';

const SECRET = 's'.repeat(40);
const ENV = { NEWSLETTER_UNSUBSCRIBE_SECRET: SECRET, WEB_APP_URL: 'https://shop.example', API_PUBLIC_URL: 'https://api.example' };

function setup(env: Record<string, string> = ENV) {
  const prisma = createFakePrisma();
  const audit = { record: jest.fn(() => Promise.resolve()) };
  const config: any = { get: (k: string) => env[k] };
  const consent = new MarketingConsentService(prisma, config, audit as any);
  const messaging: any = { isConfigured: () => true, notConfiguredReason: () => 'not configured' };
  const dispatcher: any = { kick: jest.fn(), refreshCampaigns: jest.fn(() => Promise.resolve()) };
  const newsletter = new NewsletterService(prisma, messaging, dispatcher, consent, audit as any);
  const subscribers = new SubscribersService(prisma, consent);
  const add = (o: Record<string, unknown>) => prisma.subscriber.create({ data: o });
  const optedIn = (o: Record<string, unknown>) => add({ consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form', ...o });
  const tokenFor = (target: string, channel: 'EMAIL' | 'WHATSAPP' | 'SMS' = 'EMAIL', campaignId?: string) =>
    createUnsubscribeToken({ channel, target, campaignId }, { current: SECRET });
  const emailAudience = (extra: Record<string, unknown> = {}) => ({ channel: 'EMAIL' as const, audience: { type: 'contacts' as const, allMatching: true }, ...extra });
  return { prisma, audit, consent, newsletter, subscribers, add, optedIn, tokenFor, dispatcher, emailAudience };
}
const rejects = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e as any; } throw new Error('expected rejection'); };

describe('consent: public sign-up form', () => {
  it('a new sign-up stores explicit consent with timestamp, source and wording version, and returns nothing internal', async () => {
    const { subscribers, prisma } = setup();
    const out = await subscribers.create({ email: ' Jane@Example.com ', consent: true });
    expect(out).toEqual({ subscribed: true });
    const row = prisma.subscriber.rows[0];
    expect(row).toMatchObject({ email: 'jane@example.com', consentStatus: 'OPTED_IN', consentSource: 'signup_form', consentTextVersion: 'signup-v1', source: 'signup' });
    expect(row.consentAt).toBeInstanceOf(Date);
  });

  it('answers identically for new, already-subscribed and unsubscribed addresses (no enumeration)', async () => {
    const { subscribers, consent } = setup();
    const first = await subscribers.create({ email: 'a@x.com', consent: true });
    const again = await subscribers.create({ email: 'a@x.com', consent: true });
    await consent.unsubscribeWithToken(createUnsubscribeToken({ channel: 'EMAIL', target: 'a@x.com' }, { current: SECRET }), 'unsubscribe_link');
    const afterUnsub = await subscribers.create({ email: 'a@x.com', consent: true });
    expect(again).toEqual(first);
    expect(afterUnsub).toEqual(first);
  });

  it('a repeated sign-up neither duplicates the contact nor resets the original consent evidence', async () => {
    const { subscribers, prisma } = setup();
    await subscribers.create({ email: 'a@x.com', consent: true });
    const before = { ...prisma.subscriber.rows[0] };
    await subscribers.create({ email: 'A@X.com', consent: true });
    expect(prisma.subscriber.rows).toHaveLength(1);
    expect(prisma.subscriber.rows[0].consentAt).toEqual(before.consentAt);
  });

  it('an admin-added / imported contact (no consent) gets consent from its own explicit sign-up', async () => {
    const { subscribers, prisma, add } = setup();
    await add({ email: 'b@x.com', source: 'import' });
    await subscribers.create({ email: 'b@x.com', consent: true });
    expect(prisma.subscriber.rows[0]).toMatchObject({ consentStatus: 'OPTED_IN', consentSource: 'signup_form' });
  });

  it('the public form can never re-subscribe a withdrawn or unsubscribed address', async () => {
    const { subscribers, prisma, add, consent, tokenFor } = setup();
    await add({ email: 'w@x.com', consentStatus: 'WITHDRAWN' });
    await subscribers.create({ email: 'w@x.com', consent: true });
    expect(prisma.subscriber.rows[0].consentStatus).toBe('WITHDRAWN');
    // an address that unsubscribed and has NO contact row is not created either
    await consent.unsubscribeWithToken(tokenFor('gone@x.com'), 'unsubscribe_link');
    await subscribers.create({ email: 'gone@x.com', consent: true });
    expect(prisma.subscriber.rows.find((r: any) => r.email === 'gone@x.com')).toBeUndefined();
  });

  it('an invalid address is rejected', async () => {
    const { subscribers } = setup();
    const e = await rejects(subscribers.create({ email: 'not-an-email', consent: true }));
    expect(e.status).toBe(400);
  });
});

describe('consent: admin actions', () => {
  it('a contact added by an admin has NO consent unless explicitly confirmed with a note', async () => {
    const { newsletter, prisma } = setup();
    await newsletter.createContact({ email: 'n@x.com' });
    expect(prisma.subscriber.rows[0]).toMatchObject({ consentStatus: 'NONE', consentAt: null, source: 'admin' });
    const e = await rejects(newsletter.createContact({ email: 'm@x.com', marketingConsent: true, consentNote: 'ok' }));
    expect(e.status).toBe(400);
    await newsletter.createContact({ email: 'y@x.com', marketingConsent: true, consentNote: 'Signed paper form at the 2026 expo' }, 'admin-1');
    expect(prisma.subscriber.rows.find((r: any) => r.email === 'y@x.com')).toMatchObject({
      consentStatus: 'OPTED_IN', consentSource: 'admin_manual', consentNote: 'Signed paper form at the 2026 expo', consentRecordedById: 'admin-1',
    });
  });

  it('consent cannot be created for an address that unsubscribed', async () => {
    const { newsletter, consent, tokenFor } = setup();
    await consent.unsubscribeWithToken(tokenFor('u@x.com'), 'unsubscribe_link');
    const e = await rejects(newsletter.createContact({ email: 'u@x.com', marketingConsent: true, consentNote: 'verbal consent on a call' }));
    expect(e.status).toBe(409);
    expect(e.response.code).toBe('SUPPRESSED');
  });

  it('editing a contact never changes consent, and cannot carry consent fields', async () => {
    const { newsletter, optedIn, prisma } = setup();
    const c = await optedIn({ email: 'e@x.com', name: 'Old' });
    const e = await rejects(newsletter.updateContact(c.id, { name: 'New', email: 'e@x.com', marketingConsent: false }));
    expect(e.status).toBe(400);
    await newsletter.updateContact(c.id, { name: 'New', email: 'e@x.com' });
    expect(prisma.subscriber.rows[0]).toMatchObject({ name: 'New', consentStatus: 'OPTED_IN', consentSource: 'signup_form' });
  });

  it('re-consent: a contact who unsubscribed needs explicit re-consent with evidence, then is emailable again', async () => {
    const { consent, optedIn, tokenFor, prisma, audit, newsletter, emailAudience } = setup();
    const c = await optedIn({ email: 'r@x.com' });
    await consent.unsubscribeWithToken(tokenFor('r@x.com'), 'unsubscribe_link');
    expect((await newsletter.previewAudience(emailAudience())).eligible).toBe(0);

    const blocked = await rejects(consent.recordConsent(c.id, { note: 'customer asked by phone' }, 'admin-1'));
    expect(blocked.status).toBe(409);
    expect(blocked.response.code).toBe('RECONSENT_REQUIRED');
    const weak = await rejects(consent.recordConsent(c.id, { note: 'asked', reconsent: true }, 'admin-1'));
    expect(weak.status).toBe(400);

    const before = { ...prisma.subscriber.rows[0] };
    await consent.recordConsent(c.id, { note: 'Customer asked by phone on 2026-11-08, ticket #4411', reconsent: true }, 'admin-1');
    expect(prisma.marketingSuppression.rows[0].liftedAt).toBeInstanceOf(Date);
    expect(prisma.marketingSuppression.rows[0].liftNote).toContain('ticket #4411');
    expect(prisma.subscriber.rows[0]).toMatchObject({ consentStatus: 'OPTED_IN', consentSource: 'reconsent', consentRecordedById: 'admin-1' });
    expect((await newsletter.previewAudience(emailAudience())).eligible).toBe(1);
    // the previous evidence is preserved in the audit trail
    const entry = (audit.record.mock.calls as any[]).map((x) => x[0]).find((x) => x.action === 'newsletter.consent.reconsent');
    expect(entry.before).toMatchObject({ consentSource: before.consentSource, suppressed: 1 });
    expect(entry.after).toMatchObject({ consentStatus: 'OPTED_IN', consentSource: 'reconsent', liftedSuppressions: 1 });
  });

  it('withdrawing a contact suppresses every address and number, and is audited', async () => {
    const { consent, optedIn, prisma, audit } = setup();
    const c = await optedIn({ email: 'a@x.com', extraEmails: ['b@x.com'], phone: '8801712345678' });
    await consent.withdrawContact(c.id, 'admin-1', 'asked to stop on WhatsApp');
    const keys = prisma.marketingSuppression.rows.map((r: any) => `${r.channel}:${r.target}`).sort();
    expect(keys).toEqual(['EMAIL:a@x.com', 'EMAIL:b@x.com', 'SMS:8801712345678', 'WHATSAPP:8801712345678']);
    expect(prisma.subscriber.rows[0]).toMatchObject({ consentStatus: 'WITHDRAWN' });
    expect(prisma.subscriber.rows[0].withdrawnAt).toBeInstanceOf(Date);
    expect((audit.record.mock.calls as any[]).some((x) => x[0].action === 'newsletter.consent.withdraw')).toBe(true);
  });
});

describe('import: consent and suppression safety', () => {
  const rows = [{ name: 'A', email: 'a@x.com' }, { name: 'B', email: 'b@x.com', phone: '01712345678' }];

  it('imported contacts are NOT opted in by default and therefore receive nothing', async () => {
    const { newsletter, prisma, emailAudience } = setup();
    const r = await newsletter.commitImport(rows);
    expect(r).toMatchObject({ created: 2, optedIn: 0, consentMode: 'NONE' });
    expect(prisma.subscriber.rows.every((s: any) => s.consentStatus === 'NONE' && s.source === 'import')).toBe(true);
    expect(await newsletter.previewAudience(emailAudience())).toMatchObject({ eligible: 0, excluded: { noConsent: 2 } });
  });

  it('the preview states how many will be opted in and how many will not be emailable', async () => {
    const { newsletter } = setup();
    const none = await newsletter.previewImport(rows);
    expect(none.summary).toMatchObject({ valid: 2, willBeOptedIn: 0, withoutConsent: 2 });
    const yes = await newsletter.previewImport(rows, { confirmed: true, note: 'Expo opt-in sheet, 2026-10-02' });
    expect(yes.summary).toMatchObject({ willBeOptedIn: 2, withoutConsent: 0 });
  });

  it('confirming consent without a real provenance note is refused', async () => {
    const { newsletter, prisma } = setup();
    for (const consent of [{ confirmed: true }, { confirmed: true, note: 'yes' }]) {
      const e = await rejects(newsletter.commitImport(rows, consent as any));
      expect(e.status).toBe(400);
    }
    expect(prisma.subscriber.rows).toHaveLength(0);
  });

  it('a confirmed import stores the evidence (source, note, who, when)', async () => {
    const { newsletter, prisma } = setup();
    await newsletter.commitImport(rows, { confirmed: true, note: 'Expo opt-in sheet, 2026-10-02' }, 'admin-7');
    expect(prisma.subscriber.rows[0]).toMatchObject({ consentStatus: 'OPTED_IN', consentSource: 'import_confirmed', consentNote: 'Expo opt-in sheet, 2026-10-02', consentRecordedById: 'admin-7' });
    expect(prisma.subscriber.rows[0].consentAt).toBeInstanceOf(Date);
  });

  it('importing the same file again is a no-op for consent (no reset, no duplicates)', async () => {
    const { newsletter, prisma } = setup();
    await newsletter.commitImport(rows, { confirmed: true, note: 'Expo opt-in sheet, 2026-10-02' }, 'admin-7');
    const snapshot = JSON.stringify(prisma.subscriber.rows);
    const again = await newsletter.commitImport(rows); // unconfirmed re-import
    expect(again).toMatchObject({ created: 0, optedIn: 0 });
    expect(JSON.stringify(prisma.subscriber.rows)).toBe(snapshot);
    expect(prisma.subscriber.rows).toHaveLength(2);
  });

  it('an import never lowers consent and can only promote NONE with explicit confirmation', async () => {
    const { newsletter, add, optedIn, prisma } = setup();
    await optedIn({ email: 'a@x.com' });
    await add({ email: 'b@x.com' }); // NONE
    await newsletter.commitImport(rows);
    expect(prisma.subscriber.rows.map((r: any) => r.consentStatus)).toEqual(['OPTED_IN', 'NONE']);
    await newsletter.commitImport(rows, { confirmed: true, note: 'Expo opt-in sheet, 2026-10-02' }, 'admin-7');
    expect(prisma.subscriber.rows.map((r: any) => r.consentStatus)).toEqual(['OPTED_IN', 'OPTED_IN']);
    expect(prisma.subscriber.rows[0].consentSource).toBe('signup_form'); // existing evidence untouched
  });

  it('an import cannot re-subscribe a suppressed or withdrawn contact, and reports it', async () => {
    const { newsletter, add, optedIn, consent, tokenFor, prisma } = setup();
    await optedIn({ email: 'a@x.com' });
    await consent.unsubscribeWithToken(tokenFor('a@x.com'), 'unsubscribe_link');
    await add({ email: 'b@x.com', consentStatus: 'WITHDRAWN' });
    const confirmed = { confirmed: true as const, note: 'Expo opt-in sheet, 2026-10-02' };
    const preview = await newsletter.previewImport(rows, confirmed);
    expect(preview.summary.suppressed).toBe(1);
    const r = await newsletter.commitImport(rows, confirmed, 'admin-7');
    expect(r.suppressedBlocked).toBe(1);
    expect(prisma.subscriber.rows.find((s: any) => s.email === 'b@x.com').consentStatus).toBe('WITHDRAWN');
    expect(prisma.marketingSuppression.rows.every((s: any) => s.liftedAt === null)).toBe(true);
  });

  it('a NEW contact whose address already unsubscribed is stored without consent', async () => {
    const { newsletter, consent, tokenFor, prisma } = setup();
    await consent.unsubscribeWithToken(tokenFor('a@x.com'), 'unsubscribe_link');
    await newsletter.commitImport(rows, { confirmed: true, note: 'Expo opt-in sheet, 2026-10-02' }, 'admin-7');
    expect(prisma.subscriber.rows.find((s: any) => s.email === 'a@x.com').consentStatus).toBe('NONE');
    expect(prisma.subscriber.rows.find((s: any) => s.email === 'b@x.com').consentStatus).toBe('OPTED_IN');
  });

  it('invalid rows and in-file duplicates are reported and skipped', async () => {
    const { newsletter, prisma } = setup();
    const r = await newsletter.commitImport([{ email: 'a@x.com' }, { email: 'A@x.com' }, { email: 'nope' }, {}]);
    expect(r).toMatchObject({ created: 1, duplicates: 1, invalid: 2, total: 4 });
    expect(prisma.subscriber.rows).toHaveLength(1);
  });
});

describe('campaign audiences', () => {
  it('contacts audience: only opted-in, unsuppressed, valid, de-duplicated recipients; counts match exactly', async () => {
    const { newsletter, add, optedIn, consent, tokenFor } = setup();
    await optedIn({ email: 'ok1@x.com' });
    await optedIn({ email: 'ok2@x.com', extraEmails: ['ok1@x.com'] }); // same address as ok1 (extra)
    await optedIn({ email: 'unsub@x.com' });
    await optedIn({ email: 'bad address' }); // invalid
    await add({ email: 'noconsent@x.com' });
    await add({ email: 'withdrawn@x.com', consentStatus: 'WITHDRAWN' });
    await consent.unsubscribeWithToken(tokenFor('unsub@x.com'), 'unsubscribe_link');
    const p = await newsletter.previewAudience({ channel: 'EMAIL', emailMode: 'all', audience: { type: 'contacts', allMatching: true } });
    expect(p).toMatchObject({ eligible: 2, skippedInvalid: 1, overLimit: false });
    // an unsubscribe also withdraws the contact record, so it is counted as withdrawn (suppression still wins)
    expect(p.excluded).toEqual({ noConsent: 1, withdrawn: 2, suppressed: 0 });
  });

  it('the previewed number is exactly the number of recipients the campaign creates', async () => {
    const { newsletter, optedIn, add, prisma, emailAudience } = setup();
    await optedIn({ email: 'a@x.com' }); await optedIn({ email: 'b@x.com' }); await add({ email: 'c@x.com' });
    const preview = await newsletter.previewAudience(emailAudience());
    const c: any = await newsletter.createCampaign({ channel: 'EMAIL', subject: 'Hi', body: '<p>Hello there</p>', idempotencyKey: 'key-12345678', audience: { type: 'contacts', allMatching: true } } as any, 'admin-1');
    expect(prisma.newsletterRecipient.rows.filter((r: any) => r.status === 'PENDING')).toHaveLength(preview.eligible);
    expect(c.totalRecipients).toBe(preview.eligible);
    expect(c.excluded).toEqual({ noConsent: 1, withdrawn: 0, suppressed: 0 });
  });

  it('an explicitly selected non-consenting contact is still excluded', async () => {
    const { newsletter, add } = setup();
    const c = await add({ email: 'x@x.com' });
    const p = await newsletter.previewAudience({ channel: 'EMAIL', audience: { type: 'contacts', contactIds: [c.id] } });
    expect(p).toMatchObject({ eligible: 0, excluded: { noConsent: 1 } });
  });

  it('purchaser audience: ordering is NOT consent; only purchasers with an opted-in contact and no opt-out are sent to', async () => {
    const { newsletter, prisma, optedIn, add, consent, tokenFor } = setup();
    prisma.purchasers = [
      { phone: '8801711111111', name: 'Consented', email: 'yes@x.com' },
      { phone: '8801722222222', name: 'NeverConsented', email: 'order-only@x.com' },
      { phone: '8801733333333', name: 'Unsubscribed', email: 'unsub@x.com' },
      { phone: '8801744444444', name: 'NoEmail', email: null },
      { phone: '8801755555555', name: 'NotOptedContact', email: 'none@x.com' },
    ];
    await optedIn({ email: 'yes@x.com' });
    await optedIn({ email: 'unsub@x.com' });
    await add({ email: 'none@x.com' });
    await consent.unsubscribeWithToken(tokenFor('unsub@x.com'), 'unsubscribe_link');
    const dto = { channel: 'EMAIL' as const, audience: { type: 'purchasers' as const, sku: 'SKU-1', allMatching: true } };
    const p = await newsletter.previewAudience(dto);
    expect(p).toMatchObject({ eligible: 1, skippedInvalid: 1 });
    expect(p.excluded).toEqual({ noConsent: 2, withdrawn: 0, suppressed: 1 });
    await newsletter.createCampaign({ ...dto, subject: 'S', body: '<p>Hello there</p>', idempotencyKey: 'key-purch-001' } as any, 'a');
    const sendable = prisma.newsletterRecipient.rows.filter((r: any) => r.status === 'PENDING');
    expect(sendable.map((r: any) => r.target)).toEqual(['yes@x.com']);
    expect(sendable[0].subscriberId).toBeTruthy(); // linked to the consenting contact so it is re-checked at send time
  });

  it('the purchaser list tells the admin who is emailable and who is not (and why)', async () => {
    const { newsletter, prisma, optedIn } = setup();
    prisma.purchasers = [{ phone: '8801711111111', name: 'A', email: 'yes@x.com' }, { phone: '8801722222222', name: 'B', email: 'no@x.com' }];
    await optedIn({ email: 'yes@x.com' });
    // listPurchasers also runs a count query; give the fake both shapes
    const orig = prisma.$queryRaw.bind(prisma);
    prisma.$queryRaw = async (sql: any) => (flattenSql(sql).text.includes('count(DISTINCT o."customerPhone")') ? [{ n: 2 }] : orig(sql));
    const r = await newsletter.listPurchasers({ sku: 'S', channel: 'EMAIL' } as any);
    expect(r.data.map((x: any) => [x.name, x.consented])).toEqual([['A', true], ['B', false]]);
  });

  it('a campaign whose audience has nobody eligible is refused with the reason', async () => {
    const { newsletter, add } = setup();
    await add({ email: 'a@x.com' });
    const e = await rejects(newsletter.createCampaign({ channel: 'EMAIL', subject: 'S', body: '<p>Hello there</p>', idempotencyKey: 'key-none-0001', audience: { type: 'contacts', allMatching: true } } as any));
    expect(e.status).toBe(400);
    expect(e.message).toContain('1 without marketing consent');
  });

  it('a marketing email campaign cannot be created while unsubscribe is not configured', async () => {
    const { newsletter, optedIn } = setup({ WEB_APP_URL: 'https://shop.example' });
    await optedIn({ email: 'a@x.com' });
    const e = await rejects(newsletter.createCampaign({ channel: 'EMAIL', subject: 'S', body: '<p>Hello there</p>', idempotencyKey: 'key-noconf-01', audience: { type: 'contacts', allMatching: true } } as any));
    expect(e.status).toBe(400);
    expect(e.message).toContain('NEWSLETTER_UNSUBSCRIBE_SECRET');
  });
});

describe('unsubscribe', () => {
  it('a valid token unsubscribes without any login, suppressing every address of that contact', async () => {
    const { consent, optedIn, tokenFor, prisma } = setup();
    await optedIn({ email: 'a@x.com', extraEmails: ['a2@x.com'] });
    const r = await consent.unsubscribeWithToken(tokenFor('a@x.com', 'EMAIL', 'camp-1'), 'unsubscribe_link');
    expect(r).toEqual({ ok: true, channel: 'EMAIL', alreadyUnsubscribed: false });
    const rows = prisma.marketingSuppression.rows;
    expect(rows.map((x: any) => x.target).sort()).toEqual(['a2@x.com', 'a@x.com']);
    expect(rows[0]).toMatchObject({ channel: 'EMAIL', reason: 'UNSUBSCRIBED', source: 'unsubscribe_link', campaignId: 'camp-1', liftedAt: null });
  });

  it('is idempotent: repeating it succeeds, creates nothing new and keeps the original evidence', async () => {
    const { consent, tokenFor, prisma } = setup();
    await consent.unsubscribeWithToken(tokenFor('a@x.com'), 'unsubscribe_link');
    const first = JSON.stringify(prisma.marketingSuppression.rows);
    const again = await consent.unsubscribeWithToken(tokenFor('a@x.com'), 'one_click');
    expect(again).toEqual({ ok: true, channel: 'EMAIL', alreadyUnsubscribed: true });
    expect(JSON.stringify(prisma.marketingSuppression.rows)).toBe(first); // source stays 'unsubscribe_link'
  });

  it('rejects invalid and tampered tokens and changes nothing', async () => {
    const { consent, tokenFor, prisma } = setup();
    const good = tokenFor('a@x.com');
    const raw = Buffer.from(good.slice(3), 'base64url'); raw[15] ^= 1;
    for (const bad of ['', 'junk', undefined, 42, `v1.${raw.toString('base64url')}`, createUnsubscribeToken({ channel: 'EMAIL', target: 'a@x.com' }, { current: 'z'.repeat(40) })]) {
      expect(await consent.unsubscribeWithToken(bad as any, 'unsubscribe_link')).toEqual({ ok: false });
      expect(await consent.tokenInfo(bad as any)).toEqual({ valid: false });
    }
    expect(prisma.marketingSuppression.rows).toHaveLength(0);
  });

  it('does nothing when the server secret is not configured (cannot verify, so cannot act)', async () => {
    const { consent, prisma } = setup({});
    expect(await consent.unsubscribeWithToken(createUnsubscribeToken({ channel: 'EMAIL', target: 'a@x.com' }, { current: SECRET }), 'one_click')).toEqual({ ok: false });
    expect(prisma.marketingSuppression.rows).toHaveLength(0);
  });

  it('the confirmation page data is masked and never contains the raw address', async () => {
    const { consent, tokenFor } = setup();
    const info = await consent.tokenInfo(tokenFor('jane.doe@example.com'));
    expect(info).toEqual({ valid: true, channel: 'EMAIL', masked: 'j***@example.com', alreadyUnsubscribed: false });
    expect(JSON.stringify(info)).not.toContain('jane.doe');
    await consent.unsubscribeWithToken(tokenFor('jane.doe@example.com'), 'unsubscribe_link');
    expect((await consent.tokenInfo(tokenFor('jane.doe@example.com')) as any).alreadyUnsubscribed).toBe(true);
  });

  it('an e-mail unsubscribe does not suppress other channels', async () => {
    const { consent, tokenFor, prisma } = setup();
    await consent.unsubscribeWithToken(tokenFor('a@x.com'), 'unsubscribe_link');
    expect(prisma.marketingSuppression.rows.every((r: any) => r.channel === 'EMAIL')).toBe(true);
    await consent.unsubscribeWithToken(tokenFor('8801712345678', 'SMS'), 'unsubscribe_link');
    expect(await consent.suppressedSet('SMS' as any, ['8801712345678'])).toEqual(new Set(['8801712345678']));
    expect((await consent.suppressedSet('WHATSAPP' as any, ['8801712345678'])).size).toBe(0);
  });

  it('builds a working link: page URL + RFC 8058 one-click URL whose token verifies to the right recipient', async () => {
    const { consent } = setup();
    const links = consent.buildLinks('EMAIL', 'a@x.com', 'camp-9') as any;
    expect(links.pageUrl.startsWith('https://shop.example/unsubscribe?t=')).toBe(true);
    expect(links.oneClickUrl.startsWith('https://api.example/v1/unsubscribe/one-click?t=')).toBe(true);
    const t = decodeURIComponent(links.pageUrl.split('?t=')[1]);
    expect(await consent.tokenInfo(t)).toMatchObject({ valid: true, channel: 'EMAIL' });
    expect(setup({ ...ENV, API_PUBLIC_URL: '' }).consent.buildLinks('EMAIL', 'a@x.com')?.oneClickUrl).toBeNull();
    expect(setup({}).consent.buildLinks('EMAIL', 'a@x.com')).toBeNull(); // not configured -> must not send
    expect(setup({}).consent.unsubscribeProblem()).toContain('NEWSLETTER_UNSUBSCRIBE_SECRET');
  });

  it('suppression list is searchable and paginated', async () => {
    const { consent, tokenFor } = setup();
    for (const e of ['a@x.com', 'b@x.com', 'c@y.com']) await consent.unsubscribeWithToken(tokenFor(e), 'unsubscribe_link');
    const r = await consent.listSuppressions({ page: 1, limit: 2 });
    expect(r.meta).toMatchObject({ total: 3, totalPages: 2, limit: 2 });
    expect((await consent.listSuppressions({ search: 'y.com' })).data).toHaveLength(1);
  });
});

describe('Prompt 1: unsubscribe keeps the contact record consistent', () => {
  it('unsubscribe moves the contact to WITHDRAWN, keeps the original evidence, and the suppression stays', async () => {
    const { consent, optedIn, tokenFor, prisma } = setup();
    const c = await optedIn({ email: 'a@x.com', extraEmails: ['a2@x.com'] });
    const consentAt = c.consentAt;
    await consent.unsubscribeWithToken(tokenFor('a2@x.com'), 'unsubscribe_link'); // via the EXTRA address
    expect(prisma.subscriber.rows[0]).toMatchObject({ consentStatus: 'WITHDRAWN', consentSource: 'signup_form' });
    expect(prisma.subscriber.rows[0].consentAt).toBe(consentAt);
    expect(prisma.subscriber.rows[0].withdrawnAt).toBeInstanceOf(Date);
    expect(prisma.marketingSuppression.rows.every((r: any) => r.liftedAt === null)).toBe(true);
  });

  it('a repeat unsubscribe also heals a contact whose suppression predates this rule', async () => {
    const { consent, optedIn, tokenFor, prisma } = setup();
    await optedIn({ email: 'a@x.com' });
    await prisma.marketingSuppression.create({ data: { channel: 'EMAIL', target: 'a@x.com', source: 'unsubscribe_link' } });
    const r = await consent.unsubscribeWithToken(tokenFor('a@x.com'), 'one_click');
    expect(r).toEqual({ ok: true, channel: 'EMAIL', alreadyUnsubscribed: true });
    expect(prisma.subscriber.rows[0].consentStatus).toBe('WITHDRAWN');
  });

  it('suppression wins over the contact status: even a contact set back to OPTED_IN is never emailed', async () => {
    const { newsletter, consent, optedIn, tokenFor, prisma, emailAudience } = setup();
    await optedIn({ email: 'a@x.com' });
    await consent.unsubscribeWithToken(tokenFor('a@x.com'), 'unsubscribe_link');
    prisma.subscriber.rows[0].consentStatus = 'OPTED_IN'; // simulates a bad write / manual DB edit
    expect((await newsletter.previewAudience(emailAudience())).eligible).toBe(0);
  });

  it('deleting or editing a contact never removes the suppression', async () => {
    const { newsletter, consent, optedIn, tokenFor, prisma } = setup();
    const c = await optedIn({ email: 'a@x.com' });
    await consent.unsubscribeWithToken(tokenFor('a@x.com'), 'unsubscribe_link');
    await newsletter.updateContact(c.id, { email: 'new@x.com' });
    await newsletter.deleteContact(c.id, 'admin-1');
    expect(prisma.marketingSuppression.rows).toHaveLength(1);
    expect(prisma.marketingSuppression.rows[0]).toMatchObject({ target: 'a@x.com', liftedAt: null });
  });
});

describe('Prompt 1: a new address never inherits consent', () => {
  it('changing the primary email of an OPTED_IN contact resets consent to NONE and is audited', async () => {
    const { newsletter, optedIn, prisma, audit, emailAudience } = setup();
    const c = await optedIn({ email: 'old@x.com' });
    await newsletter.updateContact(c.id, { email: 'new@x.com' }, 'admin-1');
    expect(prisma.subscriber.rows[0]).toMatchObject({ email: 'new@x.com', consentStatus: 'NONE', consentSource: 'address_changed', consentAt: null });
    expect((await newsletter.previewAudience(emailAudience())).eligible).toBe(0);
    const e = (audit.record.mock.calls as any[]).map((x) => x[0]).find((x) => x.action === 'newsletter.consent.reset_address_changed');
    expect(e).toMatchObject({ actorId: 'admin-1', before: { consentStatus: 'OPTED_IN', consentSource: 'signup_form' }, after: { consentStatus: 'NONE' } });
    expect(JSON.stringify(e)).not.toContain('@x.com');
  });

  it('adding an extra email or a phone also needs fresh consent; renaming or removing does not', async () => {
    const { newsletter, optedIn, prisma } = setup();
    const c = await optedIn({ email: 'a@x.com', extraEmails: ['b@x.com'], name: 'A' });
    await newsletter.updateContact(c.id, { name: 'Renamed', email: 'a@x.com', extraEmails: ['b@x.com'] });
    await newsletter.updateContact(c.id, { name: 'Renamed', email: 'a@x.com' }); // removes b@x.com
    expect(prisma.subscriber.rows[0].consentStatus).toBe('OPTED_IN');
    await newsletter.updateContact(c.id, { name: 'Renamed', email: 'a@x.com', extraEmails: ['c@x.com'] });
    expect(prisma.subscriber.rows[0].consentStatus).toBe('NONE');
  });

  it('a WITHDRAWN contact stays WITHDRAWN when its address changes (an opt-out is never erased by an edit)', async () => {
    const { newsletter, add, prisma } = setup();
    const c = await add({ email: 'w@x.com', consentStatus: 'WITHDRAWN', consentSource: 'signup_form' });
    await newsletter.updateContact(c.id, { email: 'w2@x.com' });
    expect(prisma.subscriber.rows[0]).toMatchObject({ email: 'w2@x.com', consentStatus: 'WITHDRAWN' });
  });

  it('a legacy sign-up whose address changed can no longer be promoted by "confirm legacy sign-ups"', async () => {
    const { newsletter, consent, add, prisma } = setup();
    const c = await add({ email: 'l@x.com', source: 'signup', consentStatus: 'NONE', consentSource: 'legacy_signup' });
    await newsletter.updateContact(c.id, { email: 'l-new@x.com' });
    expect(prisma.subscriber.rows[0].consentSource).toBe('address_changed');
    expect(await consent.confirmLegacySignups('Public form said "Subscribe to our newsletter"; owner accepts these as consent.', 'admin-1')).toEqual({ confirmed: 0, skippedSuppressed: 0 });
    expect(prisma.subscriber.rows[0].consentStatus).toBe('NONE');
  });

  it('the legacy admin endpoint (PATCH /subscribers/:id) follows the same rule and maps a duplicate to 409', async () => {
    const { subscribers, optedIn, prisma, audit } = setup();
    const c = await optedIn({ email: 'old@x.com' });
    await optedIn({ email: 'taken@x.com' });
    await subscribers.update(c.id, { email: 'new@x.com' });
    expect(prisma.subscriber.rows[0]).toMatchObject({ email: 'new@x.com', consentStatus: 'NONE', consentSource: 'address_changed' });
    expect((audit.record.mock.calls as any[]).some((x) => x[0].action === 'newsletter.consent.reset_address_changed')).toBe(true);
    const e = await rejects(subscribers.update(c.id, { email: 'taken@x.com' }));
    expect(e.status).toBe(409);
  });
});

describe('Prompt 2A: legacy PATCH /subscribers/:id audit actor', () => {
  it('the authenticated admin id reaches the consent-reset audit entry, which holds no address or number', async () => {
    const { subscribers, optedIn, audit } = setup();
    const c = await optedIn({ email: 'old@x.com', phone: '8801712345678' });
    await subscribers.update(c.id, { email: 'new@x.com' }, 'admin-42');
    const e = (audit.record.mock.calls as any[]).map((x) => x[0]).find((x) => x.action === 'newsletter.consent.reset_address_changed');
    expect(e).toMatchObject({ actorId: 'admin-42', entityId: c.id, before: { consentStatus: 'OPTED_IN' }, after: { consentStatus: 'NONE' } });
    const json = JSON.stringify(e);
    expect(json).not.toContain('@x.com');
    expect(json).not.toContain('8801712345678');
  });
  it('without an admin id (should not happen behind the admin guard) the actor is null, never a made-up value', async () => {
    const { subscribers, optedIn, audit } = setup();
    const c = await optedIn({ email: 'old@x.com' });
    await subscribers.update(c.id, { email: 'new@x.com' });
    const e = (audit.record.mock.calls as any[]).map((x) => x[0]).find((x) => x.action === 'newsletter.consent.reset_address_changed');
    expect(e.actorId).toBeNull();
  });
});
