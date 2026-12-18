import {
  SmtpEmailProvider,
  classifySmtpError,
  isSafeToFallBack,
  redactSecrets,
} from './email-provider';
import { readSmtpEnv } from '../../config/smtp.config';

const err = (o: Record<string, unknown>, message = 'boom') =>
  Object.assign(new Error(message), o);

describe('classifySmtpError (what is safe to retry, and what is not)', () => {
  it('authentication refused is AUTH and provably not accepted', () => {
    for (const e of [err({ code: 'EAUTH' }), err({ responseCode: 535 }), err({ responseCode: 534 })]) {
      const r = classifySmtpError(e, 'smtp');
      expect(r.outcome).toBe('AUTH');
      expect(r.notAccepted).toBe(true);
    }
  });

  it('4xx is TEMPORARY, 5xx is PERMANENT, both provably not accepted', () => {
    expect(classifySmtpError(err({ responseCode: 421 }), 'smtp')).toMatchObject({ outcome: 'TEMPORARY', notAccepted: true, code: 'SMTP_421' });
    expect(classifySmtpError(err({ responseCode: 451 }), 'smtp').outcome).toBe('TEMPORARY');
    expect(classifySmtpError(err({ responseCode: 550 }), 'smtp')).toMatchObject({ outcome: 'PERMANENT', notAccepted: true });
    expect(classifySmtpError(err({ code: 'EENVELOPE' }), 'smtp').outcome).toBe('PERMANENT');
  });

  it('cannot-connect errors from the OS/TLS layer are TEMPORARY and not accepted', () => {
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ETLS']) {
      expect(classifySmtpError(err({ code }), 'smtp')).toMatchObject({ outcome: 'TEMPORARY', notAccepted: true });
    }
  });

  it('nodemailer\'s generic ECONNECTION is safe ONLY before the body; a connection that dropped mid-send is UNKNOWN', () => {
    for (const command of ['CONN', 'EHLO', 'AUTH PLAIN', 'MAIL FROM', 'RCPT TO']) {
      expect(classifySmtpError(err({ code: 'ECONNECTION', command }), 'smtp')).toMatchObject({ outcome: 'TEMPORARY', notAccepted: true });
    }
    for (const command of ['DATA', 'DATA END', undefined]) {
      expect(classifySmtpError(err({ code: 'ECONNECTION', command }), 'smtp')).toMatchObject({ outcome: 'UNKNOWN', notAccepted: false });
    }
    expect(classifySmtpError(err({ code: 'ECONNABORTED', command: 'DATA' }), 'smtp').outcome).toBe('UNKNOWN');
  });

  it('a timeout BEFORE the body is sent is safe; a timeout while the body is in flight is UNKNOWN', () => {
    for (const command of ['CONN', 'EHLO', 'STARTTLS', 'AUTH PLAIN', 'MAIL FROM', 'RCPT TO']) {
      expect(classifySmtpError(err({ code: 'ETIMEDOUT', command }), 'smtp')).toMatchObject({ outcome: 'TEMPORARY', notAccepted: true });
    }
    for (const command of ['DATA', 'DATA END', undefined]) {
      expect(classifySmtpError(err({ code: 'ETIMEDOUT', command }), 'smtp')).toMatchObject({ outcome: 'UNKNOWN', notAccepted: false });
    }
    expect(classifySmtpError(err({ code: 'ECONNRESET', command: 'DATA' }), 'smtp').outcome).toBe('UNKNOWN');
    expect(classifySmtpError(err({ code: 'ESOCKET' }), 'smtp').outcome).toBe('UNKNOWN');
  });

  it('an unrecognised error is never assumed to be "not sent"', () => {
    const r = classifySmtpError(new TypeError('something odd'), 'smtp');
    expect(r.outcome).toBe('UNKNOWN');
    expect(r.notAccepted).toBe(false);
  });

  it('never leaks credentials in the message', () => {
    const r = classifySmtpError(err({ code: 'EAUTH' }, 'Invalid login for me@x.com with p4ssw0rd!'), 'smtp', ['p4ssw0rd!', 'me@x.com']);
    expect(r.message).not.toContain('p4ssw0rd!');
    expect(r.message).not.toContain('me@x.com');
    expect(redactSecrets('a secret b', ['secret'])).toBe('a *** b');
  });
});

describe('isSafeToFallBack', () => {
  const base = { provider: 'smtp' };
  it('allows only AUTH / TEMPORARY that were provably not accepted', () => {
    expect(isSafeToFallBack({ ...base, outcome: 'AUTH', notAccepted: true })).toBe(true);
    expect(isSafeToFallBack({ ...base, outcome: 'TEMPORARY', notAccepted: true })).toBe(true);
    expect(isSafeToFallBack({ ...base, outcome: 'PERMANENT', notAccepted: true })).toBe(false);
    expect(isSafeToFallBack({ ...base, outcome: 'UNKNOWN', notAccepted: false })).toBe(false);
    expect(isSafeToFallBack({ ...base, outcome: 'ACCEPTED', notAccepted: false })).toBe(false);
    // a TEMPORARY result without proof of non-acceptance must not fall back either
    expect(isSafeToFallBack({ ...base, outcome: 'TEMPORARY', notAccepted: false })).toBe(false);
  });
});

describe('SmtpEmailProvider', () => {
  const okEnv = () => readSmtpEnv({ SMTP_HOST: 'smtp.example.com', SMTP_PORT: '587', SMTP_USER: 'u', SMTP_PASSWORD: 'pw-123', SMTP_FROM_ADDRESS: 'shop@example.com' });
  const make = (sendMail: (o: any) => Promise<any>, env = okEnv()) => {
    const transport = { sendMail: jest.fn(sendMail), verify: jest.fn(() => Promise.resolve(true as const)), close: jest.fn() };
    const p = new SmtpEmailProvider('smtp', env, 'SMTP', { transportFactory: () => transport });
    return { p, transport };
  };
  const msg = { to: 'a@b.com', subject: 'Hi', html: '<p>x</p>', text: 'x' };

  it('ACCEPTED with the provider message id; passes headers (List-Unsubscribe) and a sanitised From', async () => {
    const { p, transport } = make(() => Promise.resolve({ accepted: ['a@b.com'], rejected: [], messageId: '<m1@x>' }));
    const r = await p.send({ ...msg, headers: { 'List-Unsubscribe': '<https://x/u>' } });
    expect(r).toMatchObject({ outcome: 'ACCEPTED', provider: 'smtp', messageId: '<m1@x>', notAccepted: false });
    const sent = transport.sendMail.mock.calls[0][0];
    expect(sent.headers).toEqual({ 'List-Unsubscribe': '<https://x/u>' });
    expect(sent.from).toBe('"CartStacks Scale" <shop@example.com>');
  });

  it('a server that refuses the only recipient is PERMANENT, not accepted', async () => {
    const { p } = make(() => Promise.resolve({ accepted: [], rejected: ['a@b.com'] }));
    expect(await p.send(msg)).toMatchObject({ outcome: 'PERMANENT', notAccepted: true, code: 'REJECTED' });
  });

  it('turns every transport failure into a result and never throws', async () => {
    const { p } = make(() => Promise.reject(err({ code: 'ETIMEDOUT', command: 'DATA' })));
    expect(await p.send(msg)).toMatchObject({ outcome: 'UNKNOWN', notAccepted: false });
    const b = make(() => Promise.reject(err({ code: 'EAUTH', responseCode: 535 }, 'Invalid login pw-123')));
    const r = await b.p.send(msg);
    expect(r.outcome).toBe('AUTH');
    expect(r.message).not.toContain('pw-123');
  });

  it('reports configuration problems by NAME and does not start a transport', async () => {
    const env = readSmtpEnv({ SMTP_PORT: 'abc', SMTP_USER: 'u' });
    const factory = jest.fn();
    const p = new SmtpEmailProvider('smtp', env, 'SMTP', { transportFactory: factory as any });
    expect(p.isConfigured()).toBe(false);
    expect(p.configProblems().join(' ')).toContain('SMTP_HOST');
    expect(p.configProblems().join(' ')).toContain('SMTP_PORT');
    expect(p.configProblems().join(' ')).toContain('together');
    expect(factory).not.toHaveBeenCalled();
    expect(await p.send(msg)).toMatchObject({ outcome: 'TEMPORARY', code: 'NOT_CONFIGURED', notAccepted: true });
  });

  it('verify() reports ok / the error code without throwing', async () => {
    const good = make(() => Promise.resolve({}));
    expect(await good.p.verify()).toEqual({ ok: true });
    const t = { sendMail: jest.fn(), verify: jest.fn(() => Promise.reject(err({ code: 'EAUTH' }))), close: jest.fn() };
    const p = new SmtpEmailProvider('smtp', okEnv(), 'SMTP', { transportFactory: () => t });
    expect(await p.verify()).toEqual({ ok: false, code: 'EAUTH' });
  });

  it('close() releases the pooled connections', () => {
    const { p, transport } = make(() => Promise.resolve({}));
    p.close();
    expect(transport.close).toHaveBeenCalledTimes(1);
  });
});
