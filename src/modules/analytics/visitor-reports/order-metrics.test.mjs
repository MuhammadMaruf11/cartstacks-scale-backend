import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateOrderMetricsForFixtures } from './order-metrics.core.ts';

const order = (overrides = {}) => ({
  status: 'CONFIRMED', paymentStatus: 'UNPAID', total: '1000.00', payments: [], ...overrides,
});

test('unpaid order creation is distinct and never contributes paid count or revenue', () => {
  assert.deepEqual(calculateOrderMetricsForFixtures([order()]), {
    created: 1, confirmed: 1, paid: 0, partiallyPaid: 0, paidRevenue: 0,
  });
});

test('successful payment is counted from the persisted ledger exactly once', () => {
  const paid = order({ paymentStatus: 'PAID', payments: [{ id: 'p1', status: 'PAID', amount: '1000.00' }] });
  assert.deepEqual(calculateOrderMetricsForFixtures([paid]), {
    created: 1, confirmed: 1, paid: 1, partiallyPaid: 0, paidRevenue: 1000,
  });
  assert.deepEqual(calculateOrderMetricsForFixtures([{ ...paid, payments: [...paid.payments, paid.payments[0]] }]), {
    created: 1, confirmed: 1, paid: 1, partiallyPaid: 0, paidRevenue: 1000,
  }, 'duplicate fixture payment ID models database row idempotency');
});

test('cancelled, failed and fully refunded orders do not count as paid revenue', () => {
  const rows = [
    order({ status: 'CANCELLED', paymentStatus: 'PAID', payments: [{ id: 'c', status: 'PAID', amount: '1000' }] }),
    order({ paymentStatus: 'FAILED', payments: [{ id: 'f', status: 'FAILED', amount: '1000' }] }),
    order({ status: 'REFUNDED', paymentStatus: 'REFUNDED', payments: [{ id: 'r1', status: 'PAID', amount: '1000' }, { id: 'r2', status: 'REFUNDED', amount: '1000' }] }),
  ];
  assert.deepEqual(calculateOrderMetricsForFixtures(rows), {
    created: 3, confirmed: 2, paid: 0, partiallyPaid: 0, paidRevenue: 0,
  });
});

test('partial receipt and partial refund use net ledger amounts; partial payment is not a fully paid order', () => {
  const row = order({
    paymentStatus: 'PARTIALLY_PAID',
    payments: [
      { id: 'receipt-1', status: 'PARTIALLY_PAID', amount: '600.00' },
      { id: 'receipt-2', status: 'PARTIALLY_PAID', amount: '200.00' },
      { id: 'refund-1', status: 'REFUNDED', amount: '150.00' },
    ],
  });
  assert.deepEqual(calculateOrderMetricsForFixtures([row]), {
    created: 1, confirmed: 1, paid: 0, partiallyPaid: 1, paidRevenue: 650,
  });
});

test('legacy unquantified partial row at or above total contributes zero', () => {
  const row = order({ paymentStatus: 'PARTIALLY_PAID', payments: [{ id: 'legacy', status: 'PARTIALLY_PAID', amount: '1000.00' }] });
  assert.deepEqual(calculateOrderMetricsForFixtures([row]), {
    created: 1, confirmed: 1, paid: 0, partiallyPaid: 0, paidRevenue: 0,
  });
});
