import { DEFAULT_PLATFORM_FEE, resolvePlatformFee } from './platform-fee.util';

describe('resolvePlatformFee', () => {
  it('defaults to ৳5 when the setting does not exist', () => {
    expect(DEFAULT_PLATFORM_FEE).toBe(5);
    expect(resolvePlatformFee(undefined)).toBe(5);
    expect(resolvePlatformFee(null)).toBe(5);
    expect(resolvePlatformFee('x')).toBe(5);
    expect(resolvePlatformFee([5])).toBe(5);
    expect(resolvePlatformFee({})).toBe(5);
  });
  it('can be switched off', () => {
    expect(resolvePlatformFee({ enabled: false })).toBe(0);
    expect(resolvePlatformFee({ enabled: false, amount: 9 })).toBe(0);
    expect(resolvePlatformFee({ amount: 0 })).toBe(0);
  });
  it('uses a valid configured amount, rounded to paisa', () => {
    expect(resolvePlatformFee({ amount: 8 })).toBe(8);
    expect(resolvePlatformFee({ amount: '7.5' })).toBe(7.5);
    expect(resolvePlatformFee({ amount: 1.005 })).toBe(1.01);
  });
  it('never returns a negative or non-finite fee', () => {
    for (const amount of [-1, NaN, Infinity, 'abc', {}]) {
      expect(resolvePlatformFee({ amount })).toBe(5);
    }
  });
});
