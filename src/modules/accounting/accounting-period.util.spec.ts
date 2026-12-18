import { addDays, dhakaDayStart, formatDhaka, isValidYmd, resolvePeriod, todayDhaka } from './accounting-period.util';

describe('accounting period (Asia/Dhaka, UTC+06:00)', () => {
  it('a Dhaka day starts at 18:00 UTC of the previous day', () => {
    expect(dhakaDayStart('2026-10-28').toISOString()).toBe('2026-10-27T18:00:00.000Z');
  });
  it('the end is EXCLUSIVE: next Dhaka midnight, so 23:59:59 Dhaka is in and 00:00 next day is out', () => {
    const p = resolvePeriod('2026-10-01', '2026-10-31');
    expect(p.from.toISOString()).toBe('2026-09-30T18:00:00.000Z');
    expect(p.toExclusive.toISOString()).toBe('2026-10-31T18:00:00.000Z');
    const inside = new Date('2026-10-31T17:59:59.999Z'); // 23:59:59.999 Dhaka on the 31st
    const outside = new Date('2026-10-31T18:00:00.000Z'); // 00:00 Dhaka on 1 Nov
    expect(inside < p.toExclusive).toBe(true);
    expect(outside < p.toExclusive).toBe(false);
  });
  it('an order placed at 01:00 Dhaka belongs to THAT Dhaka day, not the previous UTC day', () => {
    const placed = new Date('2026-10-27T19:00:00.000Z'); // 01:00 on 28 Oct in Dhaka
    const p = resolvePeriod('2026-10-28', '2026-10-28');
    expect(placed >= p.from && placed < p.toExclusive).toBe(true);
    expect(todayDhaka(placed)).toBe('2026-10-28');
  });
  it('defaults to the last 30 days ending today', () => {
    const p = resolvePeriod(undefined, undefined, new Date('2026-10-28T05:00:00Z'));
    expect(p.toDate).toBe('2026-10-28');
    expect(p.fromDate).toBe('2026-09-29');
  });
  it('rejects malformed, impossible, reversed and oversized ranges', () => {
    expect(() => resolvePeriod('2026-10-1', '2026-10-31')).toThrow(/YYYY-MM-DD/);
    expect(() => resolvePeriod('2026-02-30', '2026-03-05')).toThrow(/real dates/);
    expect(() => resolvePeriod('2026-10-31', '2026-10-01')).toThrow(/after/);
    expect(() => resolvePeriod('2025-01-01', '2026-10-01')).toThrow(/366/);
    expect(() => resolvePeriod('2026-01-01', '2026-12-31')).not.toThrow(); // 365 days
  });
  it('helpers', () => {
    expect(isValidYmd('2024-02-29')).toBe(true);
    expect(isValidYmd('2026-02-29')).toBe(false);
    expect(isValidYmd(20261028)).toBe(false);
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(formatDhaka(new Date('2026-10-27T19:05:00Z'))).toBe('2026-10-28 01:05');
  });
});
