// SIMULATED: a fake EmailService stands in for SMTP. Verifies delivery classification (unknown outcome is never a
// plain retryable error) and that the provider receives SANITISED html plus a plain-text alternative.
// Real SMTP delivery is NOT tested here - see docs/NEWSLETTER_VERIFICATION.md for the manual procedure.
import { MessagingService, PermanentSendError, UnknownOutcomeError } from './messaging.service';

const make = (send: (p: any) => Promise<void>) => {
  const sent: any[] = [];
  const email: any = { isConfigured: () => true, send: async (p: any) => { sent.push(p); return send(p); } };
  const env: Record<string, string> = { SMTP_HOST: 'smtp.test.local', SMTP_USER: 'u@test.local', SMTP_PASSWORD: 'pw-1234' };
  const config: any = { get: (k: string) => env[k] };
  return { svc: new MessagingService(email, config), sent };
};

describe('MessagingService email delivery', () => {
  it('sends sanitised html and a plain-text alternative built from the same content', async () => {
    const { svc, sent } = make(async () => undefined);
    await svc.send('EMAIL', 'a@b.com', 'Hi', '<p>Hello</p><script>alert(1)</script>');
    expect(sent.length).toBe(1);
    expect(String(sent[0].html).includes('script')).toBe(false);
    expect(String(sent[0].text)).toBe('Hello');
  });
  it('timeout / reset after connecting = UNKNOWN outcome (never auto-retried)', async () => {
    for (const code of ['ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ESOCKET']) {
      const { svc } = make(async () => { throw Object.assign(new Error('x'), { code, command: 'DATA' }); });
      let err: unknown; try { await svc.send('EMAIL', 'a@b.com', 's', '<p>x</p>'); } catch (e) { err = e; }
      expect(err instanceof UnknownOutcomeError).toBe(true);
    }
  });
  it('a failure while still connecting is safe to retry (not unknown)', async () => {
    const { svc } = make(async () => { throw Object.assign(new Error('x'), { code: 'ETIMEDOUT', command: 'CONN' }); });
    let err: any; try { await svc.send('EMAIL', 'a@b.com', 's', '<p>x</p>'); } catch (e) { err = e; }
    expect(err instanceof UnknownOutcomeError).toBe(false);
    expect(err instanceof PermanentSendError).toBe(false);
  });
  it('5xx reply = permanent, 4xx = temporary', async () => {
    const a = make(async () => { throw Object.assign(new Error('mailbox'), { responseCode: 550 }); });
    let e1: unknown; try { await a.svc.send('EMAIL', 'a@b.com', 's', '<p>x</p>'); } catch (e) { e1 = e; }
    expect(e1 instanceof PermanentSendError).toBe(true);
    const b = make(async () => { throw Object.assign(new Error('try later'), { responseCode: 451 }); });
    let e2: any; try { await b.svc.send('EMAIL', 'a@b.com', 's', '<p>x</p>'); } catch (e) { e2 = e; }
    expect(e2 instanceof PermanentSendError).toBe(false);
    expect(e2 instanceof UnknownOutcomeError).toBe(false);
  });
});
