import { buildSalesReport } from './accounting-rules';

const row = (status: string, orders: number, gross: number, disc: number, coupon: number, delivery: number, fees: number) => ({
  status, orders, gross, discounts: disc, couponDiscounts: coupon, delivery, fees,
  total: gross - disc + delivery + fees,
});

describe('buildSalesReport', () => {
  const rows = [
    row('COMPLETED', 2, 4000, 200, 100, 120, 10), // order value 3930
    row('PENDING', 1, 1000, 0, 0, 60, 5), //        1065
    row('CANCELLED', 1, 500, 0, 0, 60, 5), //        565
    row('RETURNED', 1, 700, 50, 0, 60, 5), //        715
    row('REFUNDED', 1, 300, 0, 0, 60, 5), //         365
    row('FAILED_DELIVERY', 1, 200, 0, 0, 60, 0), //  260
  ];
  const r = buildSalesReport(rows);

  it('completed sales are COMPLETED orders only, with every component separate', () => {
    expect(r.completed).toEqual({
      orders: 2, grossProductAmount: 4000, discounts: 200, couponDiscounts: 100, otherDiscounts: 100,
      deliveryCharges: 120, platformFees: 10, codFees: 0, orderValue: 3930, netSales: 3800,
    });
  });
  it('booked = completed + still-open orders; cancelled/returned/refunded/failed are never inside', () => {
    expect(r.booked.orders).toBe(3);
    expect(r.booked.grossProductAmount).toBe(5000);
    expect(r.booked.orderValue).toBe(3930 + 1065);
    expect(r.booked.platformFees).toBe(15);
  });
  it('excluded orders are reported apart, per status', () => {
    expect(r.excluded.orders).toBe(4);
    expect(r.excluded.orderValue).toBe(565 + 715 + 365 + 260);
    expect(Object.keys(r.excludedByStatus).sort()).toEqual(['CANCELLED', 'FAILED_DELIVERY', 'REFUNDED', 'RETURNED']);
    expect(r.excludedByStatus.RETURNED.discounts).toBe(50);
  });
  it('total = gross - discounts + delivery + fees in every bucket, and nothing is lost', () => {
    for (const b of [r.completed, r.booked, r.excluded]) {
      expect(+(b.grossProductAmount - b.discounts + b.deliveryCharges + b.platformFees + b.codFees).toFixed(2)).toBe(b.orderValue);
    }
    expect(r.booked.orders + r.excluded.orders).toBe(rows.reduce((n, x) => n + x.orders, 0));
  });
  it('empty period; Decimal-like strings from SQL; old orders with fee 0', () => {
    expect(buildSalesReport([]).completed.orders).toBe(0);
    const s = buildSalesReport([{ status: 'COMPLETED', orders: 1, gross: '1999.99', discounts: '0.00', couponDiscounts: '0.00', delivery: '60.00', fees: '0.00', total: '2059.99' }]);
    expect(s.completed.orderValue).toBe(2059.99);
    expect(s.completed.platformFees).toBe(0);
  });
  it('no float drift on 0.1 + 0.2 style sums', () => {
    const t = buildSalesReport([row('COMPLETED', 3, 0.1, 0, 0, 0.2, 0)]);
    expect(t.completed.orderValue).toBe(0.3);
  });

  it('MP11: COD fees are a separate bucket - never inside platformFees - and the total identity still holds', () => {
    const s2 = buildSalesReport([
      { status: 'COMPLETED', orders: 1, gross: '2000', discounts: '0', couponDiscounts: '0', delivery: '60', fees: '5', codFees: '0', total: '2065' }, // historical
      { status: 'COMPLETED', orders: 1, gross: '2000', discounts: '200', couponDiscounts: '200', delivery: '60', fees: '0', codFees: '20', total: '1880' }, // COD
    ]);
    expect(s2.completed.platformFees).toBe(5);
    expect(s2.completed.codFees).toBe(20);
    const b = s2.completed;
    expect(+(b.grossProductAmount - b.discounts + b.deliveryCharges + b.platformFees + b.codFees).toFixed(2)).toBe(b.orderValue);
  });
});
