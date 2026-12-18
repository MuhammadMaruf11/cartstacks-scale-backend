import {
  calculateDeliveryCharge,
  calculateWeightBandCharge,
  quoteDeliveryCharge,
  totalWeightKg,
  weightBandRates,
} from './delivery-charge.util';
import { normalizeZoneData } from './delivery-charge.service';

const zone = (over: any = {}) => ({
  id: 'z1', isDhaka: true, charge: 60, baseWeight: 1, additionalWeightUnit: 1, additionalCharge: 15, ...over,
});

describe('calculateDeliveryCharge', () => {
  it('bills the base charge up to and including the base weight', () => {
    expect(calculateDeliveryCharge(zone(), 0)).toBe(60);
    expect(calculateDeliveryCharge(zone(), 1)).toBe(60);
  });
  it('bills every started extra unit above the base weight', () => {
    expect(calculateDeliveryCharge(zone(), 1.01)).toBe(75);
    expect(calculateDeliveryCharge(zone(), 2)).toBe(75);
    expect(calculateDeliveryCharge(zone(), 3.5)).toBe(60 + 3 * 15);
  });
  it('treats NaN / Infinity / negative weight as 0kg instead of producing NaN', () => {
    for (const w of [NaN, Infinity, -Infinity, -5]) {
      expect(calculateDeliveryCharge(zone(), w)).toBe(60);
    }
  });
  it('charges only the base charge when there is no additional charge configured', () => {
    expect(calculateDeliveryCharge(zone({ additionalCharge: 0 }), 10)).toBe(60);
  });
});

describe('totalWeightKg', () => {
  it('sums weight x quantity', () => {
    expect(totalWeightKg([{ weight: 0.5, quantity: 4 }, { weight: 1, quantity: 1 }])).toBe(3);
  });
  it('counts missing / invalid / negative weights as 0', () => {
    expect(totalWeightKg([{ weight: null, quantity: 3 }, { weight: 'x', quantity: 2 }, { weight: -1, quantity: 2 }, { quantity: 9 }])).toBe(0);
  });
  it('accepts Decimal-like values (valueOf / toString)', () => {
    expect(totalWeightKg([{ weight: { valueOf: () => '0.25' }, quantity: 4 }])).toBe(1);
  });
});

describe('quoteDeliveryCharge', () => {
  const base = { zone: zone(), weightKg: 1, orderAmount: 1000, totalQuantity: 1, rules: [] as any[] };

  it('is the zone charge when there are no rules and no coupon', () => {
    expect(quoteDeliveryCharge(base)).toBe(60);
  });
  it('applies the first matching rule only', () => {
    const rules = [
      { priority: 1, conditionType: 'MIN_ORDER_AMOUNT', conditionParams: { amount: 500 }, actionType: 'FREE_DELIVERY', actionParams: {} },
      { priority: 0, conditionType: 'MIN_QUANTITY', conditionParams: { quantity: 1 }, actionType: 'FLAT_DISCOUNT', actionParams: { amount: 10 } },
    ];
    expect(quoteDeliveryCharge({ ...base, rules })).toBe(50);
  });
  it('MIN_ORDER_AMOUNT and MIN_QUANTITY boundaries are inclusive', () => {
    const amountRule = [{ conditionType: 'MIN_ORDER_AMOUNT', conditionParams: { amount: 1000 }, actionType: 'FREE_DELIVERY', actionParams: {} }];
    expect(quoteDeliveryCharge({ ...base, rules: amountRule })).toBe(0);
    expect(quoteDeliveryCharge({ ...base, orderAmount: 999.99, rules: amountRule })).toBe(60);
    const qtyRule = [{ conditionType: 'MIN_QUANTITY', conditionParams: { quantity: 2 }, actionType: 'FREE_DELIVERY', actionParams: {} }];
    expect(quoteDeliveryCharge({ ...base, totalQuantity: 2, rules: qtyRule })).toBe(0);
    expect(quoteDeliveryCharge({ ...base, totalQuantity: 1, rules: qtyRule })).toBe(60);
  });
  it('applies the delivery coupon last: Dhaka % vs outside-zone %', () => {
    const coupon = { discountValue: 100, outsideZoneDiscountValue: 25 };
    expect(quoteDeliveryCharge({ ...base, deliveryCoupon: coupon })).toBe(0);
    expect(quoteDeliveryCharge({ ...base, zone: zone({ isDhaka: false }), deliveryCoupon: coupon })).toBe(45);
    expect(quoteDeliveryCharge({ ...base, zone: zone({ isDhaka: false }), deliveryCoupon: { discountValue: 100 } })).toBe(60);
  });
  it('a coupon on top of a rule discounts the already-ruled charge', () => {
    const rules = [{ conditionType: 'MIN_QUANTITY', conditionParams: { quantity: 1 }, actionType: 'FLAT_OVERRIDE', actionParams: { amount: 40 } }];
    expect(quoteDeliveryCharge({ ...base, rules, deliveryCoupon: { discountValue: 50 } })).toBe(20);
  });
  it('clamps a nonsensical coupon percentage (never negative, never above the charge)', () => {
    expect(quoteDeliveryCharge({ ...base, deliveryCoupon: { discountValue: 250 } })).toBe(0);
    expect(quoteDeliveryCharge({ ...base, deliveryCoupon: { discountValue: -40 } })).toBe(60);
    expect(quoteDeliveryCharge({ ...base, deliveryCoupon: { discountValue: 'abc' } })).toBe(60);
  });
});

// ---------------------------------------------------------------------------
// Weight-band tariff: first 500 g / next 500 g / each additional 1,000 g
// (rates are increments; example rates below are TEST data only).
// ---------------------------------------------------------------------------
const bandZone = (over: any = {}) => zone({
  charge: 50, additionalCharge: 0,
  useWeightBands: true, bandFirstCharge: 50, bandSecondCharge: 20, bandExtraCharge: 30, ...over,
});

describe('weight-band tariff', () => {
  it.each([
    // [kg, expected]  first=50 second=20 extra=30
    [0, 50], [0.001, 50], [0.499, 50], [0.5, 50], // up to and including 500 g
    [0.501, 70], [0.75, 70], [1, 70], // 501 g .. 1,000 g
    [1.001, 100], [1.5, 100], [2, 100], // first started extra 1,000 g
    [2.001, 130], [3, 130], [3.001, 160], [10, 70 + 9 * 30],
  ])('%s kg costs %s', (kg, expected) => {
    expect(calculateDeliveryCharge(bandZone(), kg as number)).toBe(expected);
  });

  it('float noise around the boundaries lands in the right band (whole grams)', () => {
    expect(calculateDeliveryCharge(bandZone(), 0.1 + 0.4)).toBe(50); // 0.5000000000000001
    expect(calculateDeliveryCharge(bandZone(), 0.3 + 0.7)).toBe(70); // 0.9999999999999999 / 1
    expect(calculateDeliveryCharge(bandZone(), 1.0000000001)).toBe(70);
  });
  it('missing / invalid / negative weight is billed as the first band', () => {
    for (const w of [NaN, Infinity, -1, -0.5]) expect(calculateDeliveryCharge(bandZone(), w)).toBe(50);
  });
  it('rates of 0 are valid (e.g. free extra weight)', () => {
    expect(calculateDeliveryCharge(bandZone({ bandSecondCharge: 0, bandExtraCharge: 0 }), 5)).toBe(50);
  });
  it('Decimal-like / string rates (as Prisma returns them) work', () => {
    const z = bandZone({ bandFirstCharge: '50.00', bandSecondCharge: { toString: () => '20.00', valueOf: () => '20.00' }, bandExtraCharge: '30.50' });
    expect(calculateDeliveryCharge(z, 2.5)).toBe(50 + 20 + 2 * 30.5);
  });
  it('bands OFF keeps the legacy model untouched even when band rates are stored', () => {
    expect(calculateDeliveryCharge(bandZone({ useWeightBands: false, charge: 60, additionalCharge: 15 }), 3)).toBe(60 + 2 * 15);
    expect(calculateDeliveryCharge(zone(), 3)).toBe(60 + 2 * 15); // zone without band fields at all
  });
  it('an incomplete band set is never guessed: falls back to the stored legacy charge', () => {
    for (const missing of ['bandFirstCharge', 'bandSecondCharge', 'bandExtraCharge']) {
      const z = bandZone({ [missing]: null, charge: 60, additionalCharge: 0 });
      expect(weightBandRates(z)).toBeNull();
      expect(calculateDeliveryCharge(z, 3)).toBe(60);
    }
    expect(weightBandRates(bandZone({ bandExtraCharge: -5 }))).toBeNull();
    expect(weightBandRates(bandZone({ bandExtraCharge: 'abc' }))).toBeNull();
  });
  it('zones differ by their own rates', () => {
    const inside = bandZone({ bandFirstCharge: 50, bandSecondCharge: 10, bandExtraCharge: 10 });
    const outside = bandZone({ bandFirstCharge: 110, bandSecondCharge: 20, bandExtraCharge: 25 });
    expect(calculateDeliveryCharge(inside, 1.2)).toBe(70);
    expect(calculateDeliveryCharge(outside, 1.2)).toBe(155);
  });
  it('quoteDeliveryCharge layers rules then a delivery coupon on top of the band charge', () => {
    const rules = [{ conditionType: 'MIN_QUANTITY', conditionParams: { quantity: 3 }, actionType: 'FLAT_DISCOUNT', actionParams: { amount: 20 } }];
    const base = { zone: bandZone(), weightKg: 1.2, orderAmount: 500, totalQuantity: 2, rules };
    expect(quoteDeliveryCharge(base)).toBe(100); // rule does not match (2 < 3)
    expect(quoteDeliveryCharge({ ...base, totalQuantity: 3 })).toBe(80);
    expect(quoteDeliveryCharge({ ...base, totalQuantity: 3, deliveryCoupon: { discountValue: 50 } })).toBe(40);
  });
  it('calculateWeightBandCharge is usable directly', () => {
    expect(calculateWeightBandCharge({ first: 1, second: 2, extra: 3 }, 2.5)).toBe(1 + 2 + 2 * 3);
  });
});

describe('normalizeZoneData (admin write validation)', () => {
  it('legacy zone: needs a base charge, otherwise untouched', () => {
    expect(normalizeZoneData({ zoneName: 'A', charge: 60 })).toEqual({ zoneName: 'A', charge: 60 });
    expect(() => normalizeZoneData({ zoneName: 'A' })).toThrow(/base charge/);
  });
  it('bands on: all three rates required and non-negative; charge follows the first band', () => {
    const ok = normalizeZoneData({ useWeightBands: true, bandFirstCharge: 50, bandSecondCharge: 20, bandExtraCharge: 30 });
    expect(ok).toMatchObject({ charge: 50 });
    for (const bad of [
      { bandFirstCharge: 50, bandSecondCharge: 20 },
      { bandFirstCharge: 50, bandSecondCharge: 20, bandExtraCharge: null },
      { bandFirstCharge: -1, bandSecondCharge: 20, bandExtraCharge: 30 },
      { bandFirstCharge: 50, bandSecondCharge: 'x', bandExtraCharge: 30 },
    ]) {
      expect(() => normalizeZoneData({ useWeightBands: true, ...bad })).toThrow(/all three rates/);
    }
  });
  it('partial PATCH is checked against the stored zone: enabling bands without stored rates is refused', () => {
    const stored = { useWeightBands: false, charge: 60, bandFirstCharge: null, bandSecondCharge: null, bandExtraCharge: null };
    expect(() => normalizeZoneData({ useWeightBands: true }, stored)).toThrow(/all three rates/);
    const withRates = { ...stored, bandFirstCharge: 50, bandSecondCharge: 20, bandExtraCharge: 30 };
    expect(normalizeZoneData({ useWeightBands: true }, withRates)).toMatchObject({ charge: 50 });
    expect(normalizeZoneData({ bandFirstCharge: 55 }, { ...withRates, useWeightBands: true })).toMatchObject({ charge: 55 });
  });
  it('switching bands off keeps the stored legacy charge and needs no rates', () => {
    expect(normalizeZoneData({ useWeightBands: false }, { useWeightBands: true, charge: 50 })).toEqual({ useWeightBands: false });
  });
});
