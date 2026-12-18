import { allocateRefundFee } from './refund-allocation.util';

// order: goods+delivery 2060.00, fee 5.00, total 2065.00 (cents below)
const base = { orderTotalCents: 206500, feeCents: 500, alreadyRefundedCents: 0, alreadyFeeRefundedCents: 0 };

describe('allocateRefundFee', () => {
  it('no fee on the order: portion is 0 and any claim is refused', () => {
    const o = { ...base, feeCents: 0, orderTotalCents: 206000 };
    expect(allocateRefundFee({ ...o, policy: 'MANUAL', refundCents: 1000 })).toEqual({ feeCents: 0 });
    expect(allocateRefundFee({ ...o, policy: 'MANUAL', refundCents: 1000, requestedFeeCents: 0 })).toEqual({ feeCents: 0 });
    expect(allocateRefundFee({ ...o, policy: 'MANUAL', refundCents: 1000, requestedFeeCents: 100 }).error).toMatch(/no platform fee/);
  });
  it('MANUAL requires an explicit statement (0 = retain), never guesses', () => {
    expect(allocateRefundFee({ ...base, policy: 'MANUAL', refundCents: 10000 }).error).toMatch(/platform fee of 5\.00.*State how much/);
    expect(allocateRefundFee({ ...base, policy: 'MANUAL', refundCents: 10000, requestedFeeCents: 0 })).toEqual({ feeCents: 0 });
    expect(allocateRefundFee({ ...base, policy: 'MANUAL', refundCents: 206500, requestedFeeCents: 500 })).toEqual({ feeCents: 500 });
  });
  it('MANUAL bounds: not above the refund, not above the fee still refundable, not negative/fractional', () => {
    expect(allocateRefundFee({ ...base, policy: 'MANUAL', refundCents: 300, requestedFeeCents: 400 }).error).toMatch(/cannot exceed the refund/);
    expect(allocateRefundFee({ ...base, policy: 'MANUAL', refundCents: 10000, requestedFeeCents: 600 }).error).toMatch(/Only 5\.00/);
    expect(allocateRefundFee({ ...base, alreadyFeeRefundedCents: 300, policy: 'MANUAL', refundCents: 10000, requestedFeeCents: 300 }).error).toMatch(/Only 2\.00/);
    expect(allocateRefundFee({ ...base, policy: 'MANUAL', refundCents: 10000, requestedFeeCents: -1 }).error).toMatch(/0 or more/);
    expect(allocateRefundFee({ ...base, policy: 'MANUAL', refundCents: 10000, requestedFeeCents: 1.5 }).error).toMatch(/0 or more/);
  });
  it('RETAIN_FEE: always 0, a non-zero claim is refused', () => {
    expect(allocateRefundFee({ ...base, policy: 'RETAIN_FEE', refundCents: 206000 })).toEqual({ feeCents: 0 });
    expect(allocateRefundFee({ ...base, policy: 'RETAIN_FEE', refundCents: 206000, requestedFeeCents: 0 })).toEqual({ feeCents: 0 });
    expect(allocateRefundFee({ ...base, policy: 'RETAIN_FEE', refundCents: 206000, requestedFeeCents: 500 }).error).toMatch(/RETAIN_FEE/);
  });
  it('REFUND_FEE: goods first, fee last (derived across several refunds)', () => {
    expect(allocateRefundFee({ ...base, policy: 'REFUND_FEE', refundCents: 100000 })).toEqual({ feeCents: 0 });
    const second = { ...base, alreadyRefundedCents: 100000, policy: 'REFUND_FEE' as const };
    expect(allocateRefundFee({ ...second, refundCents: 106500 })).toEqual({ feeCents: 500 }); // reaches the fee
    expect(allocateRefundFee({ ...second, refundCents: 106000 })).toEqual({ feeCents: 0 });
    expect(allocateRefundFee({ ...second, refundCents: 106500, requestedFeeCents: 200 }).error).toMatch(/is 5\.00/);
    expect(allocateRefundFee({ ...base, policy: 'REFUND_FEE', refundCents: 206500 })).toEqual({ feeCents: 500 }); // full refund
  });
  it('REFUND_FEE does not hand the same fee out twice', () => {
    const r = allocateRefundFee({ ...base, alreadyRefundedCents: 206500, alreadyFeeRefundedCents: 500, policy: 'REFUND_FEE', refundCents: 0 });
    expect(r).toEqual({ feeCents: 0 });
  });
});
