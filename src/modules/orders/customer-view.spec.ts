import { toCustomerView } from './orders.service';

describe('toCustomerView — admin-only data never reaches customers', () => {
  const order = {
    id: 'o1', orderNumber: 'N1', total: 100, createdById: 'admin1', sourcePlatform: 'FACEBOOK', sourceName: 'x', sourceUrl: 'u',
    payments: [{
      id: 'p1', gateway: 'cod', amount: 100, status: 'REFUNDED', createdAt: new Date('2026-10-10'),
      txnId: 'TX1', rawResponse: { secret: 1 }, recordedById: 'admin7', source: 'ADMIN_PAYMENTS',
      reason: 'internal note about the customer', idempotencyKey: 'k-12345678', platformFeeAmount: 5, orderId: 'o1',
    }],
  };
  it('payments are cut down to id / gateway / amount / status / createdAt', () => {
    const v: any = toCustomerView(order);
    expect(Object.keys(v.payments[0]).sort()).toEqual(['amount', 'createdAt', 'gateway', 'id', 'status']);
  });
  it('still strips the existing admin-only order metadata', () => {
    const v: any = toCustomerView(order);
    for (const k of ['createdById', 'sourcePlatform', 'sourceName', 'sourceUrl']) expect(k in v).toBe(false);
    expect(v.orderNumber).toBe('N1');
  });
  it('orders without payments (or an old shape) pass through untouched', () => {
    expect(toCustomerView({ id: 'x' } as any)).toEqual({ id: 'x' });
    expect((toCustomerView({ id: 'x', payments: [] } as any) as any).payments).toEqual([]);
  });
  it('does not mutate the input', () => {
    toCustomerView(order);
    expect(Object.keys(order.payments[0]).includes('reason')).toBe(true);
  });
});
