import { mergeOrderHistory } from './order-history-merge.util';

const at = (s: string) => new Date(s);
const event = (overrides: Record<string, unknown> = {}) => ({
  id: 'event-1',
  type: 'STATUS_CHANGED',
  actorId: 'admin-1',
  actorType: 'ADMIN',
  fromStatus: 'PENDING',
  toStatus: 'CONFIRMED',
  createdAt: at('2026-12-01T10:00:00Z'),
  ...overrides,
});
const audit = (overrides: Record<string, unknown> = {}) => ({
  id: 'audit-1',
  action: 'order.status_change',
  actorId: 'admin-1',
  before: { status: 'PENDING' },
  after: { status: 'CONFIRMED' },
  createdAt: at('2026-12-01T10:00:00Z'),
  ...overrides,
});

describe('mergeOrderHistory', () => {
  it('keeps OrderEvent-only history', () => {
    expect(mergeOrderHistory([event()], [])).toHaveLength(1);
  });
  it('keeps AuditLog-only legacy history and its actor, timestamp, and values', () => {
    expect(mergeOrderHistory([], [audit()])).toMatchObject([
      {
        id: 'legacy:audit-1',
        actorId: 'admin-1',
        createdAt: at('2026-12-01T10:00:00Z'),
        metadata: { legacyAction: 'order.status_change' },
      },
    ]);
  });
  it('deduplicates equivalent status records only on exact transition and actor', () => {
    expect(mergeOrderHistory([event()], [audit()])).toHaveLength(1);
    expect(
      mergeOrderHistory([event()], [audit({ actorId: 'other' })]),
    ).toHaveLength(2);
    expect(
      mergeOrderHistory(
        [event()],
        [audit({ after: { status: 'PROCESSING' } })],
      ),
    ).toHaveLength(2);
  });
  it('retains distinct events with similar timestamps', () => {
    const payment = audit({
      id: 'payment',
      action: 'order.payment_status_change',
      before: { paymentStatus: 'UNPAID' },
      after: { paymentStatus: 'PAID' },
      createdAt: at('2026-12-01T10:00:00.001Z'),
    });
    const merged = mergeOrderHistory([event()], [payment]);
    expect(merged).toHaveLength(2);
    expect(merged[0].id).toBe('legacy:payment');
    expect(merged[1].id).toBe('event-1');
  });
  it('deduplicates payment changes and preserves repeated equivalent transitions by count', () => {
    const paymentEvent = event({
      id: 'payment-event',
      type: 'PAYMENT_STATUS_CHANGED',
      fromStatus: null,
      toStatus: null,
      fromPaymentStatus: 'UNPAID',
      toPaymentStatus: 'PAID',
    });
    const paymentAudit = audit({
      action: 'order.payment_status_change',
      before: { paymentStatus: 'UNPAID' },
      after: { paymentStatus: 'PAID' },
    });
    expect(mergeOrderHistory([paymentEvent], [paymentAudit])).toHaveLength(1);
    expect(
      mergeOrderHistory(
        [paymentEvent, { ...paymentEvent, id: 'payment-event-2' }],
        [paymentAudit],
      ),
    ).toHaveLength(2);
  });
  it('matches a legacy payment record when ledger activity kept the same order payment status', () => {
    const paymentEvent = event({
      id: 'payment-recorded',
      type: 'PAYMENT_RECORDED',
      fromStatus: null,
      toStatus: null,
      fromPaymentStatus: 'PAID',
      toPaymentStatus: 'PAID',
    });
    const paymentAudit = audit({
      action: 'order.payment_status_change',
      before: { paymentStatus: 'PAID' },
      after: { paymentStatus: 'PAID' },
    });
    expect(mergeOrderHistory([paymentEvent], [paymentAudit])).toHaveLength(1);
  });
});
