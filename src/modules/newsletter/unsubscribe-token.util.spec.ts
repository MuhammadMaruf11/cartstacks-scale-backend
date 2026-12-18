import {
  createUnsubscribeToken,
  maskTarget,
  readUnsubscribeSecrets,
  verifyUnsubscribeToken,
} from './unsubscribe-token.util';

const S1 = { current: 'a'.repeat(40) };
const S2 = { current: 'b'.repeat(40) };
const payload = { channel: 'EMAIL' as const, target: 'jane.doe@example.com', campaignId: '3f2b8d7e-1111-4222-8333-944455556666' };

describe('unsubscribe tokens', () => {
  it('round-trips the payload without any session (no login needed)', () => {
    const t = createUnsubscribeToken(payload, S1);
    expect(verifyUnsubscribeToken(t, S1)).toEqual(payload);
    expect(verifyUnsubscribeToken(createUnsubscribeToken({ channel: 'SMS', target: '8801712345678' }, S1), S1)).toEqual({ channel: 'SMS', target: '8801712345678' });
  });

  it('exposes no e-mail, phone, campaign id or database id in the URL', () => {
    const t = createUnsubscribeToken(payload, S1);
    const decodedBytes = Buffer.from(t.slice(3), 'base64url').toString('latin1');
    for (const secretPart of ['jane', 'example.com', payload.campaignId, '3f2b8d7e']) {
      expect(t).not.toContain(secretPart);
      expect(decodedBytes).not.toContain(secretPart);
    }
    expect(t).toMatch(/^v1\.[A-Za-z0-9_-]+$/); // URL-safe, no padding
    expect(t.length).toBeLessThan(400);
  });

  it('is non-guessable: the same payload never produces the same token', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) seen.add(createUnsubscribeToken(payload, S1));
    expect(seen.size).toBe(50);
  });

  it('rejects a tampered token wherever the change is (IV, ciphertext or tag)', () => {
    const t = createUnsubscribeToken(payload, S1);
    const body = Buffer.from(t.slice(3), 'base64url');
    for (const pos of [0, 5, 11, 12, 20, body.length - 17, body.length - 1]) {
      const bad = Buffer.from(body);
      bad[pos] ^= 0x01;
      expect(verifyUnsubscribeToken(`v1.${bad.toString('base64url')}`, S1)).toBeNull();
    }
    expect(verifyUnsubscribeToken(t.slice(0, -2), S1)).toBeNull(); // truncated
    expect(verifyUnsubscribeToken(t + 'A', S1)).toBeNull(); // extended
  });

  it('rejects malformed input without throwing', () => {
    for (const bad of [undefined, null, 123, {}, '', 'v1.', 'v1.!!!', 'garbage', 'v2.abc', 'v1.' + 'A'.repeat(5000), `v1.${Buffer.alloc(40).toString('base64url')}`]) {
      expect(verifyUnsubscribeToken(bad as unknown, S1)).toBeNull();
    }
  });

  it('a token made with another secret is rejected', () => {
    expect(verifyUnsubscribeToken(createUnsubscribeToken(payload, S2), S1)).toBeNull();
  });

  it('supports secret rotation: old links verify through the PREVIOUS secret only', () => {
    const old = createUnsubscribeToken(payload, S1);
    expect(verifyUnsubscribeToken(old, { current: S2.current, previous: S1.current })).toEqual(payload);
    expect(verifyUnsubscribeToken(old, S2)).toBeNull();
    expect(verifyUnsubscribeToken(createUnsubscribeToken(payload, S2), { current: S2.current, previous: S1.current })).toEqual(payload);
  });
});

describe('readUnsubscribeSecrets', () => {
  it('requires a 32+ character secret and reports the problem by NAME only', () => {
    expect(readUnsubscribeSecrets({})).toMatchObject({ secrets: null, problem: 'NEWSLETTER_UNSUBSCRIBE_SECRET is not set' });
    const short = readUnsubscribeSecrets({ NEWSLETTER_UNSUBSCRIBE_SECRET: 'short-secret-value' });
    expect(short.secrets).toBeNull();
    expect(short.problem).toContain('at least 32');
    expect(short.problem).not.toContain('short-secret-value');
  });
  it('accepts a good secret (quotes from an env_file are stripped) and an optional previous one', () => {
    const r = readUnsubscribeSecrets({ NEWSLETTER_UNSUBSCRIBE_SECRET: `"${'k'.repeat(32)}"`, NEWSLETTER_UNSUBSCRIBE_SECRET_PREVIOUS: 'p'.repeat(32) });
    expect(r.secrets).toEqual({ current: 'k'.repeat(32), previous: 'p'.repeat(32) });
    expect(readUnsubscribeSecrets({ NEWSLETTER_UNSUBSCRIBE_SECRET: 'k'.repeat(32), NEWSLETTER_UNSUBSCRIBE_SECRET_PREVIOUS: 'tiny' }).secrets).toEqual({ current: 'k'.repeat(32) });
  });
});

describe('maskTarget', () => {
  it('shows enough to recognise, not to harvest', () => {
    expect(maskTarget('EMAIL', 'jane.doe@example.com')).toBe('j***@example.com');
    expect(maskTarget('SMS', '8801712345678')).toBe('*********5678');
    expect(maskTarget('EMAIL', 'weird')).toBe('***');
  });
});
