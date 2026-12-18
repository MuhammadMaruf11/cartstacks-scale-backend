import { AuthService } from './auth.service';

// Reset-flow operations (P6.1). Fakes only — verifies AuthService's own
// behaviour: what is created, what is sent, what is logged, what is returned.
function build(opts: { smtp: boolean; sendFails?: any; user?: any; env?: string } ) {
  const logs: { level: string; msg: string }[] = [];
  const sent: any[] = [];
  const tokens: any[] = [];
  const user = opts.user === undefined ? { id: 'u-secret-id', email: 'rahim@example.com', name: 'Rahim', isActive: true } : opts.user;
  const prisma: any = {
    user: { findFirst: async () => user },
    passwordResetToken: { create: async ({ data }: any) => { tokens.push(data); return data; } },
  };
  const email: any = {
    isConfigured: () => opts.smtp,
    send: async (m: any) => { if (opts.sendFails) throw opts.sendFails; sent.push(m); },
    verifyConnection: async () => ({ ok: true }),
  };
  const cfg: Record<string, any> = { webAppUrl: 'https://shop.example.com', env: opts.env ?? 'production' };
  const config: any = { get: (k: string) => cfg[k] };
  const service = new AuthService(prisma, {} as any, config, email);
  (service as any).logger = {
    log: (m: string) => logs.push({ level: 'log', msg: m }),
    warn: (m: string) => logs.push({ level: 'warn', msg: m }),
    error: (m: string) => logs.push({ level: 'error', msg: m }),
  };
  const flush = () => new Promise((r) => setImmediate(r));
  return { service, logs, sent, tokens, flush };
}
const GENERIC = 'If an account exists for that email, a password reset link has been sent.';
const allLogs = (h: any) => h.logs.map((l: any) => l.msg).join('\n');

describe('AuthService.forgotPassword — delivery vs unavailable, no leaks', () => {
  it('SMTP configured: emails the storefront reset URL (…/account/reset-password?token=…) and logs ACCEPTED', async () => {
    const h = build({ smtp: true });
    const res = await h.service.forgotPassword('Rahim@Example.com');
    await h.flush();
    expect(res.message).toBe(GENERIC);
    expect(h.sent.length).toBe(1);
    expect(h.sent[0].to).toBe('rahim@example.com');
    expect(h.sent[0].html).toMatch(/https:\/\/shop\.example\.com\/account\/reset-password\?token=[0-9a-f]{64}/);
    expect(h.tokens.length).toBe(1);
    expect(allLogs(h)).toContain('password_reset.email_accepted');
  });

  it('SMTP missing: logs EMAIL_SERVICE_UNAVAILABLE, creates no token, sends nothing, response unchanged', async () => {
    const h = build({ smtp: false });
    const res = await h.service.forgotPassword('rahim@example.com');
    await h.flush();
    expect(res.message).toBe(GENERIC);
    expect(h.sent.length).toBe(0);
    expect(h.tokens.length).toBe(0);
    expect(allLogs(h)).toContain('password_reset.email_service_unavailable');
    expect(allLogs(h)).not.toContain('email_accepted');
  });

  it('the "unavailable" event is logged identically for an UNKNOWN email (no existence signal there)', async () => {
    const a = build({ smtp: false });
    const b = build({ smtp: false, user: null });
    await a.service.forgotPassword('rahim@example.com');
    await b.service.forgotPassword('nobody@example.com');
    expect(allLogs(a)).toBe(allLogs(b));
  });

  it('SMTP failure: logs EMAIL_FAILED with a code only; the API still answers generically', async () => {
    const err = Object.assign(new Error('Recipient address rejected: rahim@example.com'), { code: 'EENVELOPE' });
    const h = build({ smtp: true, sendFails: err });
    const res = await h.service.forgotPassword('rahim@example.com');
    await h.flush();
    expect(res.message).toBe(GENERIC);
    expect(allLogs(h)).toContain('password_reset.email_failed code=EENVELOPE');
  });

  it('no log line ever contains the token, the email address, the user id or the reset URL', async () => {
    for (const mode of [{ smtp: true }, { smtp: false }, { smtp: true, sendFails: Object.assign(new Error('to rahim@example.com'), { code: 'ECONNECTION' }) }]) {
      const h = build(mode as any);
      await h.service.forgotPassword('rahim@example.com');
      await h.flush();
      const logs = allLogs(h);
      expect(logs).not.toMatch(/[0-9a-f]{64}/);
      expect(logs).not.toContain('rahim@example.com');
      expect(logs).not.toContain('u-secret-id');
      expect(logs).not.toContain('reset-password?token');
    }
  });

  it('unknown or deactivated account: identical response, nothing created or sent', async () => {
    for (const user of [null, { id: 'x', email: 'a@b.c', name: 'A', isActive: false }]) {
      const h = build({ smtp: true, user });
      const res = await h.service.forgotPassword('a@b.c');
      await h.flush();
      expect(res.message).toBe(GENERIC);
      expect(h.sent.length).toBe(0);
      expect(h.tokens.length).toBe(0);
    }
  });

  it('the API response is returned without waiting for the SMTP server', async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const h = build({ smtp: true });
    (h.service as any).email.send = async () => { await slow; };
    const res = await h.service.forgotPassword('rahim@example.com'); // must resolve while send() is still pending
    expect(res.message).toBe(GENERIC);
    release();
  });
});
