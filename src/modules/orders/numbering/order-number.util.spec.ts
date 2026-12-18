import {
  defaultPrefixFromSlug,
  formatOrderNumber,
  normalizePrefix,
  parseSequenceValue,
  prefixCandidates,
  validateManualOrderNumber,
  validateSequenceConfig,
} from './order-number.util';

describe('order-number.util', () => {
  it('formats per-shop numbers independently', () => {
    expect(formatOrderNumber({ prefix: 'SHOPA', separator: '-', padding: 6 }, 1)).toBe('SHOPA-000001');
    expect(formatOrderNumber({ prefix: 'SHOPB', separator: '-', padding: 6 }, 1)).toBe('SHOPB-000001');
    expect(formatOrderNumber({ prefix: 'BK', separator: '', padding: 6 }, 41n)).toBe('BK000041');
  });

  it('normalises and validates prefixes', () => {
    expect(normalizePrefix(' shopa ')).toBe('SHOPA');
    expect(normalizePrefix('bad prefix')).toBeNull();
    expect(normalizePrefix('')).toBeNull();
    expect(normalizePrefix('A'.repeat(13))).toBeNull();
  });

  it('derives a default prefix from the shop slug and offers fallbacks', () => {
    expect(defaultPrefixFromSlug('moto-gear-bd')).toBe('MOTOGEAR');
    expect(defaultPrefixFromSlug('---')).toBe('SHOP');
    const c = prefixCandidates('MOTOGEAR', 3);
    expect(c).toEqual(['MOTOGEAR', 'MOTOGEAR2', 'MOTOGEAR3']);
  });

  it('recognises numbers that have the sequence shape', () => {
    const f = { prefix: 'SHOPA', separator: '-', padding: 6 };
    expect(parseSequenceValue('SHOPA-000042', f)).toBe(42n);
    expect(parseSequenceValue('SHOPB-000042', f)).toBeNull();
    expect(parseSequenceValue('SHOPA-42X', f)).toBeNull();
  });

  it('validates manual external numbers and preserves them as typed', () => {
    expect(validateManualOrderNumber('  FB-2024/0099 ')).toEqual({ ok: true, value: 'FB-2024/0099' });
    expect(validateManualOrderNumber('ab').ok).toBe(true);
    expect(validateManualOrderNumber('123-4567890-1234567').ok).toBe(true);
    expect(validateManualOrderNumber('DR:99812').ok).toBe(true);
    expect(validateManualOrderNumber('has space').ok).toBe(false);
    expect(validateManualOrderNumber('<script>').ok).toBe(false);
    expect(validateManualOrderNumber('').ok).toBe(false);
    expect(validateManualOrderNumber('x'.repeat(64)).ok).toBe(true);
    expect(validateManualOrderNumber('x'.repeat(65)).ok).toBe(false);
    expect(validateManualOrderNumber('   ').ok).toBe(false);
  });

  it('validates sequence configuration changes', () => {
    expect(validateSequenceConfig({ prefix: 'ab', padding: 4, separator: '-', nextValue: 10 })).toEqual({
      ok: true,
      value: { prefix: 'AB', padding: 4, separator: '-', nextValue: 10n },
    });
    expect(validateSequenceConfig({ separator: '*' }).ok).toBe(false);
    expect(validateSequenceConfig({ padding: 0 }).ok).toBe(false);
    expect(validateSequenceConfig({ nextValue: 0 }).ok).toBe(false);
    expect(validateSequenceConfig({ prefix: 'a b' }).ok).toBe(false);
  });
});
