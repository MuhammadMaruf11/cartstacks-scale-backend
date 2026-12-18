import { generateRecoveryToken, hashRecoveryToken, isPlausibleToken } from './abandoned-cart.token';

describe('recovery token', () => {
  it('is 256-bit random, URL-safe and unique', () => {
    const set = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const t = generateRecoveryToken();
      expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
      set.add(t);
    }
    expect(set.size).toBe(500);
  });
  it('only a SHA-256 hash is derived; the hash differs from the token and is stable', () => {
    const t = generateRecoveryToken();
    expect(hashRecoveryToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashRecoveryToken(t)).not.toContain(t);
    expect(hashRecoveryToken(t)).toBe(hashRecoveryToken(t));
    expect(hashRecoveryToken(t)).not.toBe(hashRecoveryToken(generateRecoveryToken()));
  });
  it('rejects junk before any database lookup', () => {
    for (const bad of [undefined, null, 5, '', 'abc', 'a'.repeat(44), `${'a'.repeat(42)}!`, {}, ['x']]) expect(isPlausibleToken(bad)).toBe(false);
    expect(isPlausibleToken(generateRecoveryToken())).toBe(true);
  });
});
