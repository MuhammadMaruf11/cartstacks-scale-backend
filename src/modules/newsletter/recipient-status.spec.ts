import { computeCounters, displayStatus, displayStatusAfterEvent, displayStatusWhere, DISPLAY_STATUSES } from './recipient-status';

describe('recipient display status', () => {
  it('maps stored columns to the admin vocabulary (UNKNOWN never looks like FAILED; RETRY is a scheduled retry)', () => {
    expect(displayStatus({ status: 'PENDING', nextAttemptAt: null })).toBe('PENDING');
    expect(displayStatus({ status: 'PENDING', nextAttemptAt: new Date() })).toBe('RETRY');
    expect(displayStatus({ status: 'SENDING' })).toBe('SENDING');
    expect(displayStatus({ status: 'SENT' })).toBe('ACCEPTED');
    expect(displayStatus({ status: 'FAILED', outcomeUnknown: false })).toBe('FAILED');
    expect(displayStatus({ status: 'FAILED', outcomeUnknown: true })).toBe('UNKNOWN');
    expect(displayStatus({ status: 'SKIPPED' })).toBe('EXCLUDED');
    expect(displayStatus({ status: 'SUPPRESSED' })).toBe('EXCLUDED');
  });

  it('has a database filter for every display status, and FAILED/UNKNOWN are disjoint', () => {
    for (const d of DISPLAY_STATUSES) expect(displayStatusWhere(d)).toBeTruthy();
    expect(displayStatusWhere('FAILED')).toEqual({ status: 'FAILED', outcomeUnknown: false });
    expect(displayStatusWhere('UNKNOWN')).toEqual({ status: 'FAILED', outcomeUnknown: true });
  });

  it('counters reconcile: eligible + excluded = total; every recipient is in exactly one bucket', () => {
    const g = (status: string, n: number, outcomeUnknown = false) => ({ status, outcomeUnknown, _count: { _all: n } });
    const c = computeCounters([g('PENDING', 10), g('SENDING', 2), g('SENT', 30), g('FAILED', 3), g('FAILED', 1, true), g('SKIPPED', 2), g('SUPPRESSED', 4)], 4);
    expect(c).toEqual({ total: 52, eligible: 46, excluded: 6, pending: 6, retry: 4, sending: 2, accepted: 30, failed: 3, unknown: 1 });
    expect(c.pending + c.retry + c.sending + c.accepted + c.failed + c.unknown + c.excluded).toBe(c.total);
  });

  it('event -> display status', () => {
    expect(displayStatusAfterEvent({ type: 'RETRY_SCHEDULED', toStatus: 'PENDING' })).toBe('RETRY');
    expect(displayStatusAfterEvent({ type: 'UNKNOWN_OUTCOME', toStatus: 'FAILED' })).toBe('UNKNOWN');
    expect(displayStatusAfterEvent({ type: 'ACCEPTED', toStatus: 'SENT' })).toBe('ACCEPTED');
    expect(displayStatusAfterEvent({ type: 'CLAIMED', toStatus: 'SENDING' })).toBe('SENDING');
    expect(displayStatusAfterEvent({ type: 'RETRIED', toStatus: 'PENDING' })).toBe('PENDING');
  });
});
