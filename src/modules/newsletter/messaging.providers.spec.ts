// SIMULATED: nodemailer and fetch are stubbed (no SMTP server / Meta / Twilio is contacted). These tests verify
// provider independence, routing and secret handling. They do NOT prove real delivery.
import { EmailService } from '../email/email.service';
import { MessagingService } from './messaging.service';
import { Logger } from '@nestjs/common';

jest.mock('nodemailer', () => ({
  createTransport: jest.fn((options: { host?: string }) => {
    if (options.host === 'explode') {
      throw new Error('stub transport initialization failure');
    }
    return {
      verify: jest.fn(() => {
        if (options.host === 'bad-login') {
          return Promise.reject(
            Object.assign(new Error('stub authentication failure'), {
              code: 'EAUTH',
            }),
          );
        }
        return Promise.resolve(true);
      }),
      sendMail: jest.fn(() =>
        Promise.resolve({
          messageId: 'stub-message-id',
          accepted: ['recipient@test.local'],
          rejected: [],
        }),
      ),
    };
  }),
}));

const SECRET = 'S3cr3t-VALUE-9999';
const SMTP = { SMTP_HOST: 'smtp.test.local', SMTP_USER: 'u@test.local', SMTP_PASSWORD: SECRET };
const WA = { WHATSAPP_PHONE_NUMBER_ID: '109876543210987', WHATSAPP_ACCESS_TOKEN: SECRET };
const TW = { SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_AUTH_TOKEN: SECRET, SMS_SENDER: '+15550001111' };

// ConfigService stand-in: flat keys + the derived smtp.* keys (as configuration.ts builds them)
function cfg(env: Record<string, string>) {
  const smtp = { host: env.SMTP_HOST, port: Number(env.SMTP_PORT || 587), secure: false, user: env.SMTP_USER, password: env.SMTP_PASSWORD, fromAddress: 'bikubuy@gmail.com', fromName: 'Bikubuy' };
  return { get: (k: string) => (k.startsWith('smtp.') ? (smtp as any)[k.slice(5)] : env[k]) } as any;
}
const build = (env: Record<string, string>) => {
  const config = cfg(env);
  const email = new EmailService(config);
  return new MessagingService(email, config);
};
const capturedLogs: string[] = [];
const logs = () => capturedLogs;
beforeEach(() => {
  capturedLogs.length = 0;
  jest.spyOn(Logger.prototype, 'log')
    .mockImplementation((message: unknown) => {
      capturedLogs.push(String(message));
    });
  jest.spyOn(Logger.prototype, 'warn')
    .mockImplementation((message: unknown) => {
      capturedLogs.push(String(message));
    });
  jest.spyOn(Logger.prototype, 'error')
    .mockImplementation((message: unknown) => {
      capturedLogs.push(String(message));
    });
});
afterEach(() => jest.restoreAllMocks());
const withFetch = async (impl: (url: string, init?: any) => Promise<any>, fn: () => Promise<void>) => {
  const orig = (globalThis as any).fetch;
  const calls: Array<{ url: string; init: any }> = [];
  (globalThis as any).fetch = async (url: string, init: any) => { calls.push({ url, init }); return impl(url, init); };
  try { await fn(); } finally { (globalThis as any).fetch = orig; }
  return calls;
};
const ok = (body: any = {}) => Promise.resolve({ ok: true, status: 200, json: async () => body });

describe('provider independence (simulated)', () => {
  it('Email works with WhatsApp and SMS unavailable', async () => {
    const m = build({ ...SMTP });
    expect(m.isConfigured('EMAIL')).toBe(true);
    expect(m.isConfigured('WHATSAPP')).toBe(false);
    expect(m.isConfigured('SMS')).toBe(false);
    await m.send('EMAIL', 'a@b.com', 'Hi', '<p>x</p>'); // must not throw
  });
  it('WhatsApp works with Email unavailable', () => {
    const m = build({ ...WA });
    expect(m.isConfigured('EMAIL')).toBe(false);
    expect(m.isConfigured('WHATSAPP')).toBe(true);
  });
  it('SMS works with Email unavailable', () => {
    const m = build({ ...TW });
    expect(m.isConfigured('EMAIL')).toBe(false);
    expect(m.isConfigured('SMS')).toBe(true);
  });
  it('7. a failing SMTP transport initialisation disables only Email; the others and startup are unaffected', () => {
    capturedLogs.length = 0;
    const m = build({ SMTP_HOST: 'explode', SMTP_USER: 'u@t.local', SMTP_PASSWORD: SECRET, ...WA, ...TW });
    expect(m.isConfigured('EMAIL')).toBe(false);
    expect(m.isConfigured('WHATSAPP')).toBe(true);
    expect(m.isConfigured('SMS')).toBe(true);
    expect(m.notConfiguredReason('EMAIL')).toContain('SMTP transport could not be started');
  });
  it('INVALID settings block only that channel', () => {
    const m = build({ ...SMTP, SMTP_PORT: 'abc', ...WA });
    expect(m.isConfigured('EMAIL')).toBe(false);
    expect(m.status('EMAIL').state).toBe('INVALID');
    expect(m.isConfigured('WHATSAPP')).toBe(true);
  });
});

describe('dispatch uses the correct provider (simulated)', () => {
  it('WHATSAPP -> Meta Graph API only', async () => {
    const m = build({ ...SMTP, ...WA, ...TW });
    const calls = await withFetch(() => ok({ messages: [{ id: 'wamid.1' }] }), async () => {
      const r = await m.send('WHATSAPP', '8801700000000', '', '<p>Hello</p>');
      expect(r.providerMessageId).toBe('wamid.1');
    });
    expect(calls.length).toBe(1);
    expect(calls[0].url).toContain('graph.facebook.com');
    expect(calls[0].url).toContain('109876543210987/messages');
  });
  it('SMS twilio -> Twilio only; SMS http -> the gateway only', async () => {
    const t = build({ ...WA, ...TW });
    const c1 = await withFetch(() => ok({ sid: 'SM1' }), async () => { await t.send('SMS', '8801700000000', '', 'Hello'); });
    expect(c1.length).toBe(1);
    expect(c1[0].url).toContain('api.twilio.com');
    const h = build({ SMS_PROVIDER: 'http', SMS_API_URL: 'https://gw.test/send?to={to}&m={message}', SMS_SENDER: 'S' });
    const c2 = await withFetch(() => ok(), async () => { await h.send('SMS', '8801700000000', '', 'Hello'); });
    expect(c2.length).toBe(1);
    expect(c2[0].url).toContain('gw.test');
  });
  it('an unconfigured channel never calls any provider and fails with an actionable reason', async () => {
    const m = build({ ...SMTP });
    const calls = await withFetch(() => ok(), async () => {
      let msg = ''; try { await m.send('WHATSAPP', '8801700000000', '', 'x'); } catch (e) { msg = (e as Error).message; }
      expect(msg).toContain('WHATSAPP_PHONE_NUMBER_ID');
    });
    expect(calls.length).toBe(0);
  });
});

describe('connection tests and secrets (simulated)', () => {
  it('test results map to configured / not configured / invalid / connection failed without leaking secrets', async () => {
    capturedLogs.length = 0;
    const m = build({ SMTP_HOST: 'bad-login', SMTP_USER: 'u@t.local', SMTP_PASSWORD: SECRET, ...WA, ...TW });
    const e = await m.testConnection('EMAIL');
    expect(e.state).toBe('CONNECTION_FAILED');
    expect(e.code).toBe('EAUTH');
    let wa: any; await withFetch(() => Promise.resolve({ ok: false, status: 401 }), async () => { wa = await m.testConnection('WHATSAPP'); });
    expect(wa.state).toBe('CONNECTION_FAILED');
    expect(wa.message).toContain('token was rejected');
    let tw: any; await withFetch(() => ok({}), async () => { tw = await m.testConnection('SMS'); });
    expect(tw.state).toBe('CONNECTED');
    const none = build({});
    expect((await none.testConnection('EMAIL')).state).toBe('NOT_CONFIGURED');
    const bad = build({ SMTP_HOST: 'h', SMTP_PORT: 'zzz' });
    expect((await bad.testConnection('EMAIL')).state).toBe('INVALID');
    const gw = build({ SMS_PROVIDER: 'http', SMS_API_URL: 'https://gw.test/?to={to}', SMS_SENDER: 'S' });
    expect((await gw.testConnection('SMS')).state).toBe('UNTESTABLE');
    expect(JSON.stringify([e, wa, tw]).includes(SECRET)).toBe(false);
  });
  it('8. nothing logged at startup or during checks contains a secret', () => {
    capturedLogs.length = 0;
    const m = build({ SMTP_HOST: 'explode', SMTP_USER: 'u@t.local', SMTP_PASSWORD: SECRET, ...WA, ...TW });
    m.onModuleInit();
    m.isConfigured('EMAIL'); m.isConfigured('WHATSAPP'); m.isConfigured('SMS');
    expect(logs().length > 0).toBe(true);
    expect(logs().join('\n').includes(SECRET)).toBe(false);
  });
  it('boot log names the state of each provider', () => {
    capturedLogs.length = 0;
    build({ ...WA }).onModuleInit();
    const l = logs().join('\n');
    expect(l).toContain('EMAIL: NOT_CONFIGURED (missing SMTP_HOST)');
    expect(l).toContain('WHATSAPP: CONFIGURED');
    expect(l).toContain('SMS: NOT_CONFIGURED (missing SMS_PROVIDER)');
  });
});
