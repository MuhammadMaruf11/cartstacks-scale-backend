// SOURCE-LEVEL pipeline test: Jodit-style HTML -> createCampaign (stored) -> findOne / details (retrieved) ->
// previewContent (composer preview) -> dispatcher.process -> REAL MessagingService -> the payload handed to the (fake)
// SMTP sender. Persistence is the in-memory Prisma fake; SMTP is a fake: no real mail, no browser, no Jodit runtime.
import { createFakePrisma } from '../../../test/helpers/fake-prisma';
import { MarketingConsentService } from './marketing-consent.service';
import { MessagingService } from './messaging.service';
import { NewsletterDispatcher } from './newsletter.dispatcher';
import { NewsletterService } from './newsletter.service';

const SECRET = 's'.repeat(40);
const ENV: Record<string, string> = {
  NEWSLETTER_UNSUBSCRIBE_SECRET: SECRET, WEB_APP_URL: 'https://shop.example', API_PUBLIC_URL: 'https://api.example',
  SMTP_HOST: 'smtp.test.local', SMTP_USER: 'u@test.local', SMTP_PASSWORD: 'pw-1234',
};

// what the Jodit composer emits (inline styles, target/rel on links, https image) plus hostile additions a tampered client could send
const JODIT =
  '<h2 style="text-align: center;">Winter sale</h2>' +
  '<p style="text-align: justify;">Save <strong>20%</strong> on <em>everything</em>, <u>today</u>. ' +
  '<span style="font-size: 18px; color: rgb(220, 38, 38); font-family: Arial, Helvetica, sans-serif;">Big</span> ' +
  '<a href="https://shop.example/sale?a=1&amp;b=2" target="_blank" rel="opener">Shop now</a></p>' +
  '<ul><li>One</li><li>Two</li></ul>' +
  '<table style="width: 100%; border-collapse: collapse;"><tbody><tr><td style="width: 50%; border: 1px solid #ddd; padding: 8px;">A</td><td>B</td></tr></tbody></table>' +
  '<p><img src="https://res.cloudinary.com/demo/image/upload/a.jpg" alt="Sale" width="300"></p>';
const HOSTILE =
  '<script>alert(1)</script><p onclick="x()">tap</p><a href="javascript:alert(1)">bad link</a>' +
  '<img src="https://ok.example/p.png" onerror="alert(2)"><img src="http://plain.example/p.png"><img src="data:image/png;base64,AAAA">' +
  '<iframe src="https://evil.example"></iframe><style>p{display:none}</style><form action="https://evil.example"><input name="x"></form>';

function setup() {
  const prisma = createFakePrisma();
  const audit = { record: jest.fn(() => Promise.resolve()) };
  const config: any = { get: (k: string) => ENV[k] };
  const consent = new MarketingConsentService(prisma, config, audit as any);
  const sent: any[] = [];
  const email: any = { isConfigured: () => true, send: async (p: any) => { sent.push(p); } };
  const messaging = new MessagingService(email, config);
  const dispatcher = new NewsletterDispatcher(prisma, messaging, consent);
  jest.spyOn(dispatcher as any, 'kick').mockImplementation(() => undefined);
  const newsletter = new NewsletterService(prisma, messaging, dispatcher as any, consent, audit as any);
  return { prisma, newsletter, dispatcher, sent };
}
const claimAll = (prisma: any, campaignId: string) =>
  prisma.newsletterRecipient.rows.filter((r: any) => r.campaignId === campaignId && r.status === 'PENDING').map((r: any, i: number) => {
    r.status = 'SENDING'; r.attempts = 1; r.claimToken = `tok-${i}`; r.lockedAt = new Date();
    return { id: r.id, campaignId, target: r.target, subscriberId: r.subscriberId, attempts: 1, claimToken: r.claimToken };
  });

describe('rich text pipeline: editor -> stored -> preview -> dispatcher -> SMTP payload', () => {
  it('keeps Jodit formatting at every stage, with identical HTML in storage, preview and the SMTP payload (plus the unsubscribe footer)', async () => {
    const { prisma, newsletter, dispatcher, sent } = setup();
    await prisma.subscriber.create({ data: { email: 'a@x.com', consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
    const c: any = await newsletter.createCampaign({ channel: 'EMAIL', subject: 'Sale', body: JODIT, idempotencyKey: 'key-rich-001', audience: { type: 'contacts', allMatching: true } } as any, 'admin-1');

    // persistence + retrieval
    const stored = prisma.newsletterCampaign.rows[0].body as string;
    const fetched: any = await newsletter.findOne(c.id);
    expect(fetched.body).toBe(stored);
    const norm = (s: string) => s.replace(/: /g, ':');
    for (const needle of ['<h2', 'text-align:center', '<strong>20%</strong>', '<em>everything</em>', '<u>today</u>', 'font-size:18px', 'color:rgb(220, 38, 38)', '<ul>', '<li>One</li>', '<table', 'border:1px solid #ddd', 'src="https://res.cloudinary.com/demo/image/upload/a.jpg"', 'href="https://shop.example/sale?a=1&amp;b=2"'])
      expect(norm(stored)).toContain(norm(needle));
    expect(stored).toContain('rel="noopener noreferrer nofollow"');   // link hardened, editor's rel replaced
    expect(stored).not.toContain('rel="opener"');

    // preview parity: what the composer shows is what was stored
    const preview = newsletter.previewContent('EMAIL', JODIT);
    expect(preview.html).toBe(stored);
    expect(preview.blank).toBe(false);

    // dispatcher -> real MessagingService -> SMTP sender
    await (dispatcher as any).process(claimAll(prisma, c.id));
    expect(sent).toHaveLength(1);
    const mail = sent[0];
    expect(mail.to).toBe('a@x.com');
    expect(mail.html.startsWith(stored)).toBe(true);                 // body unchanged, footer appended after it
    expect(mail.html).toContain('Unsubscribe</a>');
    expect(mail.html).toMatch(/href="https:\/\/[^"]*"[^>]*>Unsubscribe/);
    expect(mail.headers['List-Unsubscribe']).toMatch(/^<https:\/\/api\.example\//);
    expect(mail.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(prisma.newsletterRecipient.rows[0].status).toBe('SENT');

    // plain-text alternative: readable, keeps link destinations, no markup, has the unsubscribe URL
    expect(mail.text).toContain('Winter sale');
    expect(mail.text).toContain('Shop now (https://shop.example/sale?a=1&b=2)');
    expect(mail.text).toContain('Unsubscribe: https://');
    expect(mail.text).not.toMatch(/<[a-z!/]/i);
  });

  it('hostile markup from a tampered client never reaches storage, preview or the SMTP payload', async () => {
    const { prisma, newsletter, dispatcher, sent } = setup();
    await prisma.subscriber.create({ data: { email: 'a@x.com', consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
    const c: any = await newsletter.createCampaign({ channel: 'EMAIL', subject: 'Sale', body: `<p>Hello</p>${HOSTILE}`, idempotencyKey: 'key-rich-002', audience: { type: 'contacts', allMatching: true } } as any, 'admin-1');
    await (dispatcher as any).process(claimAll(prisma, c.id));
    const stored = prisma.newsletterCampaign.rows[0].body as string;
    const preview = newsletter.previewContent('EMAIL', `<p>Hello</p>${HOSTILE}`).html as string;
    for (const out of [stored, preview, sent[0].html as string]) {
      for (const bad of ['<script', 'onclick', 'onerror', 'javascript:', '<iframe', '<style', '<form', '<input', 'data:image', 'http://plain.example', 'display:none'])
        expect(out.toLowerCase()).not.toContain(bad.toLowerCase());
      expect(out).toContain('src="https://ok.example/p.png"');   // the safe https image survives, its handler does not
      expect(out).toContain('Hello');
    }
    expect(sent[0].text).not.toContain('alert(');
  });

  it('a body that is only an empty editor paragraph is refused (nothing stored, nothing queued)', async () => {
    const { prisma, newsletter } = setup();
    await prisma.subscriber.create({ data: { email: 'a@x.com', consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
    await expect(newsletter.createCampaign({ channel: 'EMAIL', subject: 'x', body: '<p><br></p><script>1</script>', idempotencyKey: 'key-rich-003', audience: { type: 'contacts', allMatching: true } } as any, 'a')).rejects.toMatchObject({ status: 400 });
    expect(prisma.newsletterCampaign.rows).toHaveLength(0);
    expect(prisma.newsletterRecipient.rows).toHaveLength(0);
  });

  it('a campaign stored BEFORE sanitisation existed is cleaned again at send time', async () => {
    const { prisma, newsletter, dispatcher, sent } = setup();
    await prisma.subscriber.create({ data: { email: 'a@x.com', consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
    const c: any = await newsletter.createCampaign({ channel: 'EMAIL', subject: 'x', body: '<p>ok</p>', idempotencyKey: 'key-rich-004', audience: { type: 'contacts', allMatching: true } } as any, 'a');
    prisma.newsletterCampaign.rows[0].body = '<p>legacy</p><script>steal()</script>';   // simulates an old, unsanitised row
    await (dispatcher as any).process(claimAll(prisma, c.id));
    expect(sent[0].html).toContain('legacy');
    expect(sent[0].html).not.toContain('<script');
  });

  it('WhatsApp / SMS bodies are stored as plain text (no HTML), not as editor markup', async () => {
    const { prisma, newsletter } = setup();
    await prisma.subscriber.create({ data: { phone: '8801712345678', consentStatus: 'OPTED_IN', consentAt: new Date(), consentSource: 'signup_form' } });
    const p = newsletter.previewContent('SMS', '<p>Hello <b>you</b><script>x</script></p>');
    expect(p).toMatchObject({ html: null, text: 'Hello you' });
  });
});
