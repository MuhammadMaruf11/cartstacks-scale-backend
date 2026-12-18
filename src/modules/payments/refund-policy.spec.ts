import { BadRequestException } from '@nestjs/common';
import {
  autoRefundBlockedMessage, maxRefundCents, refundPolicyViolation, resolveRefundPolicy,
} from './refund-policy.util';
import { planOrderLevelChange, validateLedger } from './payment-ledger.util';
import { applyOrderLevelPaymentStatus, refundPolicyCheck } from './payment-ledger.tx';

describe('refund policy (platform fee)', () => {
  it('defaults to MANUAL — nothing is decided for the owner', () => {
    for (const v of [undefined, null, {}, { policy: 'x' }, 'RETAIN_FEE', 5]) expect(resolveRefundPolicy(v)).toBe('MANUAL');
    expect(resolveRefundPolicy({ policy: 'RETAIN_FEE' })).toBe('RETAIN_FEE');
    expect(resolveRefundPolicy({ policy: 'REFUND_FEE' })).toBe('REFUND_FEE');
  });
  it('cap: never above the money received; RETAIN_FEE holds the fee back', () => {
    const base = { receivedCents: 206500, platformFeeCents: 500 };
    expect(maxRefundCents({ ...base, policy: 'MANUAL' })).toBe(206500);
    expect(maxRefundCents({ ...base, policy: 'REFUND_FEE' })).toBe(206500);
    expect(maxRefundCents({ ...base, policy: 'RETAIN_FEE' })).toBe(206000);
    // received less than the fee (tiny partial payment): nothing refundable, never negative
    expect(maxRefundCents({ receivedCents: 300, platformFeeCents: 500, policy: 'RETAIN_FEE' })).toBe(0);
    expect(maxRefundCents({ receivedCents: 0, platformFeeCents: 500, policy: 'MANUAL' })).toBe(0);
  });
  it('violation message names the retained fee', () => {
    expect(refundPolicyViolation({ refundedCents: 206000, receivedCents: 206500, platformFeeCents: 500, policy: 'RETAIN_FEE' })).toBeNull();
    expect(refundPolicyViolation({ refundedCents: 206500, receivedCents: 206500, platformFeeCents: 500, policy: 'RETAIN_FEE' }))
      .toMatch(/exceeds the refundable amount ৳2060.00.*platform fee ৳5.00 is retained.*RETAIN_FEE/);
    expect(refundPolicyViolation({ refundedCents: 206500, receivedCents: 206500, platformFeeCents: 500, policy: 'MANUAL' })).toBeNull();
  });
  it('automatic full refund: refused for a fee order unless the policy is REFUND_FEE; unaffected without a fee', () => {
    expect(autoRefundBlockedMessage(0, 'MANUAL')).toBeNull();
    expect(autoRefundBlockedMessage(500, 'REFUND_FEE')).toBeNull();
    expect(autoRefundBlockedMessage(500, 'MANUAL')).toMatch(/platform fee of ৳5.00.*MANUAL.*Payments/);
    expect(autoRefundBlockedMessage(500, 'RETAIN_FEE')).toMatch(/retained/);
  });
});

describe('ledger integration of the policy', () => {
  const rows = [
    { id: 'p1', amount: 2065, status: 'PAID' },
    { id: '__new__', amount: 2065, status: 'REFUNDED' },
  ];
  it('"never more than received" still applies first, with or without a policy', () => {
    const over = [{ id: 'p1', amount: 1000, status: 'PAID' }, { id: 'n', amount: 1001, status: 'REFUNDED' }];
    expect(validateLedger(over, 2065, true)).toMatch(/exceeds the money received/);
    expect(validateLedger(over, 2065, true, () => null)).toMatch(/exceeds the money received/);
  });
  it('the policy callback caps the total refunded', () => {
    const check = (s: any) => refundPolicyViolation({ ...s, platformFeeCents: 500, policy: 'RETAIN_FEE' });
    expect(validateLedger(rows, 2065, true, check)).toMatch(/platform fee ৳5.00 is retained/);
    const ok = [rows[0], { id: 'n', amount: 2060, status: 'REFUNDED' }];
    expect(validateLedger(ok, 2065, true, check)).toBeNull();
    expect(validateLedger(rows, 2065, false, check)).toBeNull(); // only checked when a refund is being written
  });
  it('order-level refund plan: refused only when the caller passes a block message; legacy behaviour otherwise', () => {
    const args = { orderStatus: 'COMPLETED', orderTotal: 2065, rows: [{ id: 'p1', amount: 2065, status: 'PAID' }], requested: 'REFUNDED' as const };
    expect(planOrderLevelChange(args).ops).toEqual([{ kind: 'createRow', status: 'REFUNDED', amount: 2065, gateway: undefined }]);
    expect(planOrderLevelChange({ ...args, autoRefundBlocked: null }).error).toBeUndefined();
    expect(planOrderLevelChange({ ...args, autoRefundBlocked: 'blocked!' })).toEqual({ ops: [], error: 'blocked!' });
  });
});

// A tiny fake tx: only what lockOrder / applyOrderLevelPaymentStatus / refundPolicyCheck use.
function fakeTx(order: any, payments: any[], policySetting?: any) {
  const state = { created: [] as any[], settingReads: 0 };
  const tx: any = {
    $queryRaw: async () => [],
    order: { findUnique: async () => ({ ...order }), update: async () => ({}) },
    payment: {
      findMany: async () => payments.map((p) => ({ ...p })),
      create: async ({ data }: any) => { state.created.push(data); return data; },
      update: async () => ({}),
    },
    siteSetting: {
      findUnique: async () => { state.settingReads++; return policySetting === undefined ? null : { value: policySetting }; },
    },
  };
  return { tx, state };
}
const feeOrder = (over: any = {}) => ({ id: 'o1', status: 'COMPLETED', total: 2065, paymentStatus: 'PAID', platformFee: 5, ...over });
const paid = [{ id: 'p1', amount: 2065, status: 'PAID', gateway: 'cod' }];

describe('applyOrderLevelPaymentStatus + refund policy', () => {
  it('MANUAL (setting missing): the automatic refund of a fee order is refused and nothing is written', async () => {
    const { tx, state } = fakeTx(feeOrder(), paid);
    await expect(applyOrderLevelPaymentStatus(tx, { orderId: 'o1', status: 'REFUNDED' as any, codGateway: 'cod' }))
      .rejects.toThrow(/platform fee of ৳5.00/);
    expect(state.created).toHaveLength(0);
  });
  it('RETAIN_FEE: refused as well', async () => {
    const { tx } = fakeTx(feeOrder(), paid, { policy: 'RETAIN_FEE' });
    await expect(applyOrderLevelPaymentStatus(tx, { orderId: 'o1', status: 'REFUNDED' as any, codGateway: 'cod' }))
      .rejects.toThrow(/RETAIN_FEE/);
  });
  it('REFUND_FEE: refunds everything received, including the fee, exactly once', async () => {
    const { tx, state } = fakeTx(feeOrder(), paid, { policy: 'REFUND_FEE' });
    await applyOrderLevelPaymentStatus(tx, { orderId: 'o1', status: 'REFUNDED' as any, codGateway: 'cod' });
    expect(state.created).toEqual([expect.objectContaining({ status: 'REFUNDED', amount: 2065 })]);
  });
  it('an order WITHOUT a fee keeps the legacy automatic refund and never reads the policy', async () => {
    const { tx, state } = fakeTx(feeOrder({ platformFee: 0 }), paid);
    await applyOrderLevelPaymentStatus(tx, { orderId: 'o1', status: 'REFUNDED' as any, codGateway: 'cod' });
    expect(state.created).toHaveLength(1);
    expect(state.settingReads).toBe(0);
  });
  it('a pre-fee order (platformFee column value absent) behaves like fee 0', async () => {
    const { platformFee: _p, ...legacy } = feeOrder();
    const { tx, state } = fakeTx(legacy, paid);
    await applyOrderLevelPaymentStatus(tx, { orderId: 'o1', status: 'REFUNDED' as any, codGateway: 'cod' });
    expect(state.created).toHaveLength(1);
  });
});

describe('refundPolicyCheck (explicit Payments refunds)', () => {
  const order: any = { id: 'o1', status: 'COMPLETED', total: 2065, paymentStatus: 'PAID', platformFee: 5 };
  it('is undefined (policy irrelevant, setting not read) when the order has no fee', async () => {
    const { tx, state } = fakeTx({}, []);
    expect(await refundPolicyCheck(tx, { ...order, platformFee: 0 })).toBeUndefined();
    expect(await refundPolicyCheck(tx, { ...order, platformFee: undefined })).toBeUndefined();
    expect(state.settingReads).toBe(0);
  });
  it('RETAIN_FEE caps the explicit refund at received minus the fee; MANUAL / REFUND_FEE allow up to received', async () => {
    const t = { receivedCents: 206500, refundedCents: 206500 };
    const retain = await refundPolicyCheck(fakeTx({}, [], { policy: 'RETAIN_FEE' }).tx, order);
    expect(retain!(t)).toMatch(/retained/);
    expect(retain!({ ...t, refundedCents: 206000 })).toBeNull();
    for (const setting of [undefined, { policy: 'MANUAL' }, { policy: 'REFUND_FEE' }]) {
      const c = await refundPolicyCheck(fakeTx({}, [], setting).tx, order);
      expect(c!(t)).toBeNull();
    }
  });
});
