import { applySnapshotToOrder, buildInvoiceSnapshot } from './invoice-snapshot.util';

const order = (over: any = {}) => ({
  customerName: 'A', customerPhone: '017', shippingAddress: 'addr',
  subtotal: '2000.00', discountAmount: '200.00', deliveryCharge: '60.00', platformFee: '5.00', total: '1865.00',
  items: [{ productNameSnapshot: 'Helmet', unitPrice: '1000.00', quantity: 2, lineTotal: '2000.00' }],
  ...over,
});

describe('invoice snapshot and platform fee', () => {
  it('freezes the fee and the parts reconcile to the total', () => {
    const s = buildInvoiceSnapshot(order());
    expect(s.platformFee).toBe(5);
    expect(s.subtotal - s.discountAmount + s.deliveryCharge + (s.platformFee ?? 0)).toBe(s.total);
  });
  it('an order without the column / value (created before the fee) snapshots a fee of 0', () => {
    const { platformFee: _omit, ...legacy } = order({ discountAmount: '0', total: '2060.00' });
    expect(buildInvoiceSnapshot(legacy as any).platformFee).toBe(0);
  });
  it('applying a NEW snapshot over the live order keeps the fee exactly once', () => {
    const live = { ...order(), id: 'o1', paymentStatus: 'UNPAID' };
    const out: any = applySnapshotToOrder(live, buildInvoiceSnapshot(order()));
    expect(out.platformFee).toBe(5);
    expect(out.total).toBe(1865);
  });
  it('applying an OLD v1 snapshot (no platformFee key) renders a fee of 0 and the old total', () => {
    const old = { version: 1, issuedAt: 'x', customerName: 'A', customerPhone: '017', customerEmail: null,
      shippingAddress: 'a', subtotal: 2000, discountAmount: 0, deliveryCharge: 60, total: 2060, couponCode: null, items: [] };
    const out: any = applySnapshotToOrder({ ...order(), platformFee: '5.00' }, old);
    expect(out.platformFee).toBe(0); // the live row's value must NOT leak into an issued old invoice
    expect(out.total).toBe(2060);
  });
  it('an order with no snapshot at all renders from the live row (existing orders: fee 0)', () => {
    const live: any = order({ platformFee: '0.00', discountAmount: '0', total: '2060.00' });
    expect(applySnapshotToOrder(live, null)).toBe(live);
  });
});
