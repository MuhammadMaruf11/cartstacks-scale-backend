import { EmailDeliveryOrchestrator } from './email-delivery';
import type { DeliveryResult, EmailProviderAdapter } from './email-provider';

const accepted = (provider: string): DeliveryResult => ({ provider, outcome: 'ACCEPTED', notAccepted: false, messageId: `<${provider}>` });
const auth = (provider: string): DeliveryResult => ({ provider, outcome: 'AUTH', notAccepted: true, code: 'EAUTH' });
const temp = (provider: string): DeliveryResult => ({ provider, outcome: 'TEMPORARY', notAccepted: true, code: 'ECONNREFUSED' });
const unknown = (provider: string): DeliveryResult => ({ provider, outcome: 'UNKNOWN', notAccepted: false, code: 'ETIMEDOUT' });
const permanent = (provider: string): DeliveryResult => ({ provider, outcome: 'PERMANENT', notAccepted: true, code: 'SMTP_550' });

function adapter(id: string, results: DeliveryResult[], configured = true) {
  const send = jest.fn(() => Promise.resolve(results.length > 1 ? (results.shift() as DeliveryResult) : results[0]));
  const a: EmailProviderAdapter = {
    id,
    isConfigured: () => configured,
    configProblems: () => (configured ? [] : [`${id} is not configured`]),
    verify: () => Promise.resolve({ ok: configured }),
    send,
    close: jest.fn(),
  };
  return { a, send };
}
const msg = { to: 'a@b.com', subject: 's', html: '<p>x</p>' };

describe('EmailDeliveryOrchestrator fallback safety', () => {
  it('a successful first provider is the only one used', async () => {
    const A = adapter('smtp', [accepted('smtp')]);
    const B = adapter('smtp2', [accepted('smtp2')]);
    const o = new EmailDeliveryOrchestrator([A.a, B.a], true);
    expect((await o.send(msg)).provider).toBe('smtp');
    expect(B.send).not.toHaveBeenCalled();
  });

  it('fallback is OFF by default: an auth failure is returned and the second provider is NOT tried', async () => {
    const A = adapter('smtp', [auth('smtp')]);
    const B = adapter('smtp2', [accepted('smtp2')]);
    const o = new EmailDeliveryOrchestrator([A.a, B.a], false);
    expect((await o.send(msg)).outcome).toBe('AUTH');
    expect(B.send).not.toHaveBeenCalled();
  });

  it('SAFE failures fall back when explicitly enabled (auth refused, provably-not-accepted temporary)', async () => {
    for (const first of [auth('smtp'), temp('smtp')]) {
      const A = adapter('smtp', [first]);
      const B = adapter('smtp2', [accepted('smtp2')]);
      const r = await new EmailDeliveryOrchestrator([A.a, B.a], true).send(msg);
      expect(r).toMatchObject({ outcome: 'ACCEPTED', provider: 'smtp2' });
      expect(A.send).toHaveBeenCalledTimes(1);
      expect(B.send).toHaveBeenCalledTimes(1);
    }
  });

  it('NEVER falls back after an UNKNOWN outcome (the first provider may already have accepted it)', async () => {
    const A = adapter('smtp', [unknown('smtp')]);
    const B = adapter('smtp2', [accepted('smtp2')]);
    const r = await new EmailDeliveryOrchestrator([A.a, B.a], true).send(msg);
    expect(r).toMatchObject({ outcome: 'UNKNOWN', provider: 'smtp', notAccepted: false });
    expect(B.send).not.toHaveBeenCalled();
  });

  it('never falls back after a PERMANENT (bad recipient) failure', async () => {
    const A = adapter('smtp', [permanent('smtp')]);
    const B = adapter('smtp2', [accepted('smtp2')]);
    const r = await new EmailDeliveryOrchestrator([A.a, B.a], true).send(msg);
    expect(r.outcome).toBe('PERMANENT');
    expect(B.send).not.toHaveBeenCalled();
  });

  it('an UNKNOWN result from the SECOND provider is also returned as unknown (no third attempt)', async () => {
    const A = adapter('smtp', [temp('smtp')]);
    const B = adapter('smtp2', [unknown('smtp2')]);
    const C = adapter('smtp3', [accepted('smtp3')]);
    const r = await new EmailDeliveryOrchestrator([A.a, B.a, C.a], true).send(msg);
    expect(r).toMatchObject({ outcome: 'UNKNOWN', provider: 'smtp2' });
    expect(C.send).not.toHaveBeenCalled();
  });

  it('when every provider fails safely the LAST result is returned (still safe to retry later)', async () => {
    const A = adapter('smtp', [auth('smtp')]);
    const B = adapter('smtp2', [temp('smtp2')]);
    const r = await new EmailDeliveryOrchestrator([A.a, B.a], true).send(msg);
    expect(r).toMatchObject({ outcome: 'TEMPORARY', provider: 'smtp2', notAccepted: true });
  });

  it('unconfigured providers are never called; none configured -> clear NOT_CONFIGURED result', async () => {
    const A = adapter('smtp', [accepted('smtp')], false);
    const B = adapter('smtp2', [accepted('smtp2')]);
    expect((await new EmailDeliveryOrchestrator([A.a, B.a], true).send(msg)).provider).toBe('smtp2');
    expect(A.send).not.toHaveBeenCalled();
    const none = await new EmailDeliveryOrchestrator([adapter('smtp', [], false).a], true).send(msg);
    expect(none).toMatchObject({ outcome: 'TEMPORARY', code: 'NOT_CONFIGURED', notAccepted: true });
  });

  it('a provider with repeated provider-level failures is skipped for a cooldown (when a fallback exists), then retried', async () => {
    let t = 1_000_000;
    const A = adapter('smtp', [auth('smtp')]);
    const B = adapter('smtp2', [accepted('smtp2')]);
    const o = new EmailDeliveryOrchestrator([A.a, B.a], true, () => t);
    for (let i = 0; i < 3; i++) await o.send(msg);
    expect(A.send).toHaveBeenCalledTimes(3);
    expect(o.health()[0].state).toBe('DEGRADED');
    await o.send(msg); // A is cooling down: B goes first
    expect(A.send).toHaveBeenCalledTimes(3);
    t += 61_000;
    await o.send(msg); // cooldown over
    expect(A.send).toHaveBeenCalledTimes(4);
  });

  it('the only provider is always tried even while degraded (nothing else could send)', async () => {
    let t = 5;
    const A = adapter('smtp', [auth('smtp')]);
    const o = new EmailDeliveryOrchestrator([A.a], true, () => t);
    for (let i = 0; i < 5; i++) await o.send(msg);
    expect(A.send).toHaveBeenCalledTimes(5);
  });

  it('a bad-recipient failure does not degrade the provider', async () => {
    const A = adapter('smtp', [permanent('smtp')]);
    const o = new EmailDeliveryOrchestrator([A.a], true);
    for (let i = 0; i < 6; i++) await o.send(msg);
    expect(o.health()[0]).toMatchObject({ state: 'HEALTHY', consecutiveFailures: 0 });
  });

  it('health() exposes configuration problems by name and never any secret', () => {
    const o = new EmailDeliveryOrchestrator([adapter('smtp', [], false).a], false);
    expect(o.health()[0]).toMatchObject({ id: 'smtp', state: 'NOT_CONFIGURED', configured: false });
    expect(o.health()[0].problems[0]).toContain('not configured');
  });
});
