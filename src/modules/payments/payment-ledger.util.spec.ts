import {
  computeInvoicePaymentSummary,
  summarisePayments,
  toCents,
  validateLedger,
  validateRow,
  validateTransition,
} from './payment-ledger.util';

const row = (status: string, amount: number, id = Math.random().toString(36)) => ({ id, status, amount });

describe('summarisePayments — derived order payment status', () => {
  it('no rows -> UNPAID', () => {
    expect(summarisePayments([], 1000).derivedStatus).toBe('UNPAID');
  });
  it('pending / failed attempts do not count as money', () => {
    expect(summarisePayments([row('UNPAID', 1000)], 1000).derivedStatus).toBe('UNPAID');
    expect(summarisePayments([row('FAILED', 1000)], 1000).derivedStatus).toBe('FAILED');
    expect(summarisePayments([row('FAILED', 1000), row('UNPAID', 1000)], 1000).derivedStatus).toBe('UNPAID');
  });
  it('a failed retry after a partial payment does not erase the partial', () => {
    const s = summarisePayments([row('PARTIALLY_PAID', 400), row('FAILED', 600)], 1000);
    expect(s.derivedStatus).toBe('PARTIALLY_PAID');
    expect(s.dueCents).toBe(60000);
  });
  it('instalments add up: 400 + 600 of 1000 -> PAID', () => {
    const s = summarisePayments([row('PARTIALLY_PAID', 400), row('PAID', 600)], 1000);
    expect(s.receivedCents).toBe(100000);
    expect(s.derivedStatus).toBe('PAID');
    expect(s.dueCents).toBe(0);
  });
  it('editing one payment does not decide the order status on its own', () => {
    // Old behaviour copied the edited row (PAID, 300) onto the order => PAID.
    expect(summarisePayments([row('PAID', 300)], 1000).derivedStatus).toBe('PARTIALLY_PAID');
  });
  it('full refund -> REFUNDED; partial refund keeps PARTIALLY_PAID', () => {
    expect(summarisePayments([row('PAID', 1000), row('REFUNDED', 1000)], 1000).derivedStatus).toBe('REFUNDED');
    expect(summarisePayments([row('PAID', 1000), row('REFUNDED', 250)], 1000).derivedStatus).toBe('PARTIALLY_PAID');
  });
  it('legacy single COD row: PARTIALLY_PAID with amount == total is unquantified', () => {
    const s = summarisePayments([row('PARTIALLY_PAID', 1000)], 1000);
    expect(s.unquantifiedPartial).toBe(true);
    expect(s.receivedCents).toBe(0);
    expect(s.derivedStatus).toBe('PARTIALLY_PAID');
  });
  it('legacy single COD row PAID / REFUNDED / FAILED derive the same status', () => {
    expect(summarisePayments([row('PAID', 1000)], 1000).derivedStatus).toBe('PAID');
    expect(summarisePayments([row('REFUNDED', 1000)], 1000).derivedStatus).toBe('REFUNDED');
    expect(summarisePayments([row('FAILED', 1000)], 1000).derivedStatus).toBe('FAILED');
  });
  it('uses integer cents (0.1 + 0.2 style drift cannot leave a 1-paisa due)', () => {
    const s = summarisePayments([row('PARTIALLY_PAID', 0.1), row('PAID', 0.2)], 0.3);
    expect(s.derivedStatus).toBe('PAID');
    expect(toCents(0.29)).toBe(29);
  });
});

describe('validateRow / validateLedger / validateTransition', () => {
  it('rejects a single amount above the order total', () => {
    expect(validateRow(row('UNPAID', 1000.01), 1000)).toMatch(/exceeds the order total/);
  });
  it('money rows need a positive amount; partial must be below total', () => {
    expect(validateRow(row('PAID', 0), 1000)).toMatch(/greater than zero/);
    expect(validateRow(row('PARTIALLY_PAID', 1000), 1000)).toMatch(/less than the order total/);
    expect(validateRow(row('PARTIALLY_PAID', 999.99), 1000)).toBeNull();
  });
  it('cumulative receipts may not exceed the total (I1)', () => {
    expect(validateLedger([row('PAID', 600), row('PAID', 600)], 1000, false)).toMatch(/exceed the order total by 200\.00/);
    expect(validateLedger([row('PAID', 600), row('PAID', 400)], 1000, false)).toBeNull();
  });
  it('a refund cannot exceed money received (I2) but legacy refunded rows are not re-validated', () => {
    expect(validateLedger([row('PAID', 300), row('REFUNDED', 500)], 1000, true)).toMatch(/exceeds the money received/);
    expect(validateLedger([row('REFUNDED', 1000)], 1000, false)).toBeNull();
  });
  it('transitions: no un-paying recorded money, refunded is final (I4)', () => {
    expect(validateTransition('PAID', 'UNPAID')).toMatch(/record a refund/);
    expect(validateTransition('PARTIALLY_PAID', 'FAILED')).toMatch(/record a refund/);
    expect(validateTransition('REFUNDED', 'PAID')).toMatch(/final/);
    expect(validateTransition('UNPAID', 'PAID')).toBeNull();
    expect(validateTransition('PAID', 'REFUNDED')).toMatch(/separate REFUNDED payment/);
    expect(validateTransition('UNPAID', 'REFUNDED')).toMatch(/separate REFUNDED payment/);
    expect(validateTransition('PAID', 'PAID')).toBeNull();
  });
});

describe('computeInvoicePaymentSummary (partial-payment due)', () => {
  it('PAID -> paid total, due 0', () => {
    expect(computeInvoicePaymentSummary({ paymentStatus: 'PAID', total: 1000, payments: [] })).toEqual({ paidCents: 100000, dueCents: 0, amountKnown: true });
  });
  it('quantified partial -> real paid and due', () => {
    expect(computeInvoicePaymentSummary({ paymentStatus: 'PARTIALLY_PAID', total: 1000, payments: [row('PARTIALLY_PAID', 400)] })).toEqual({ paidCents: 40000, dueCents: 60000, amountKnown: true });
  });
  it('unquantified legacy partial -> amount NOT known (no fake "Paid 0 / Due total")', () => {
    expect(computeInvoicePaymentSummary({ paymentStatus: 'PARTIALLY_PAID', total: 1000, payments: [row('PARTIALLY_PAID', 1000)] }).amountKnown).toBe(false);
  });
  it('REFUNDED -> nothing due; UNPAID -> full due', () => {
    expect(computeInvoicePaymentSummary({ paymentStatus: 'REFUNDED', total: 1000, payments: [] }).dueCents).toBe(0);
    expect(computeInvoicePaymentSummary({ paymentStatus: 'UNPAID', total: 1000, payments: [] }).dueCents).toBe(100000);
  });
});
