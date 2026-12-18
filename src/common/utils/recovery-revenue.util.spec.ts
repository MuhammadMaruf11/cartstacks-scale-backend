import {
  countsAsRevenue,
  isStorefrontOrder,
  revenueOrderWhere,
  storefrontOrderWhere,
} from './recovery-revenue.util';
import { matches } from '../../modules/abandoned-carts/abandoned-cart.testkit';

describe('recovery revenue rules', () => {
  it.each(['CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY'])('order status %s never counts as revenue', (status) => {
    expect(countsAsRevenue({ status, paymentStatus: 'PAID' })).toBe(false);
    expect(matches({ status, paymentStatus: 'PAID' }, revenueOrderWhere())).toBe(false);
  });
  it.each(['FAILED', 'REFUNDED'])('payment status %s never counts as revenue', (paymentStatus) => {
    expect(countsAsRevenue({ status: 'PROCESSING', paymentStatus })).toBe(false);
    expect(matches({ status: 'PROCESSING', paymentStatus }, revenueOrderWhere())).toBe(false);
  });
  it('a COD order that is still UNPAID is valid revenue (not excluded for being unpaid)', () => {
    expect(countsAsRevenue({ status: 'PENDING', paymentStatus: 'UNPAID' })).toBe(true);
    expect(matches({ status: 'SHIPPED', paymentStatus: 'UNPAID' }, revenueOrderWhere())).toBe(true);
  });
  it('PAID / PARTIALLY_PAID orders in a normal state count', () => {
    expect(countsAsRevenue({ status: 'COMPLETED', paymentStatus: 'PAID' })).toBe(true);
    expect(countsAsRevenue({ status: 'CONFIRMED', paymentStatus: 'PARTIALLY_PAID' })).toBe(true);
  });

  const storefront = { createdById: null, importSource: null, sourcePlatform: 'BIKUBUY' };
  it('only genuine storefront orders are attributable', () => {
    expect(isStorefrontOrder(storefront)).toBe(true);
    expect(isStorefrontOrder({ ...storefront, sourcePlatform: null })).toBe(true);
    expect(isStorefrontOrder({ ...storefront, createdById: 'admin1' })).toBe(false); // admin-created
    expect(isStorefrontOrder({ ...storefront, importSource: 'Daraz' })).toBe(false); // imported
    expect(isStorefrontOrder({ ...storefront, sourcePlatform: 'FACEBOOK' })).toBe(false); // third party
    for (const o of [storefront, { ...storefront, sourcePlatform: null }, { ...storefront, createdById: 'a' }, { ...storefront, importSource: 'x' }, { ...storefront, sourcePlatform: 'OTHER' }]) {
      expect(matches(o, storefrontOrderWhere())).toBe(isStorefrontOrder(o));
    }
  });
});
