import { genericCsvAdapter } from './generic-csv.adapter';
import { IMPORT_MAX_MONEY_CENTS, importCents, importFinancialProblems } from './order-import-financial.util';
import { isStockNeutralOrder, planOrderStockDelta } from '../order-stock-delta.util';

// PHASE 11DK - PURE tests (no Prisma / Nest): the write-time financial invariants of an imported order, their agreement
// with the generic-v1 adapter, and the stock-neutral rule that separates imported orders from manual ones.

const ok = (o: any = {}) => ({
  lines: [{ sku: 'S1', quantity: 2, unitPrice: 450 }, { sku: 'S2', quantity: 1, unitPrice: 300 }],
  subtotal: 1200, discountAmount: 100, deliveryCharge: 60, total: 1160, ...o,
});

describe('importCents', () => {
  it('converts amounts with at most 2 decimals exactly, despite binary floating point', () => {
    expect(importCents(0)).toBe(0);
    expect(importCents(4.35)).toBe(435);
    expect(importCents(1.15)).toBe(115);
    expect(importCents(33.33)).toBe(3333);
    expect(importCents(0.1 + 0.2)).toBe(30);
    expect(importCents(9999999999.99)).toBe(IMPORT_MAX_MONEY_CENTS);
  });
  it('rejects negatives, NaN, Infinity, non-numbers, a third decimal and anything above DECIMAL(12,2)', () => {
    for (const v of [-1, -0.01, NaN, Infinity, undefined, null, '100', 100.005, 10000000000, 1e15]) expect(importCents(v)).toBeNull();
  });
});

describe('importFinancialProblems', () => {
  it('accepts a consistent order (discount and delivery included)', () => {
    expect(importFinancialProblems(ok())).toEqual([]);
    expect(importFinancialProblems(ok({ discountAmount: 1200, deliveryCharge: 0, total: 0 }))).toEqual([]); // discount == subtotal
  });
  it('flags a total that disagrees with subtotal - discount + delivery', () => {
    expect(importFinancialProblems(ok({ total: 1200 }))).toContain('total must equal subtotal - discount_amount + delivery_charge');
  });
  it('flags a subtotal that disagrees with the lines, and a discount above the subtotal', () => {
    expect(importFinancialProblems(ok({ subtotal: 1199, total: 1159 }))).toContain('subtotal does not equal the sum of the item lines');
    expect(importFinancialProblems(ok({ discountAmount: 1300, total: -40 }))).toEqual(expect.arrayContaining(['discount_amount is greater than subtotal']));
  });
  it('flags invalid quantities and prices on a line', () => {
    expect(importFinancialProblems(ok({ lines: [{ sku: 'S1', quantity: 0, unitPrice: 10 }], subtotal: 0, total: 0 }))).toContain('an item quantity is not a whole number of at least 1');
    expect(importFinancialProblems(ok({ lines: [{ sku: 'S1', quantity: 1.5, unitPrice: 10 }], subtotal: 15, total: 15 }))).toContain('an item quantity is not a whole number of at least 1');
    expect(importFinancialProblems(ok({ lines: [{ sku: 'S1', quantity: 1, unitPrice: -10 }], subtotal: 0, total: 0 }))).toContain('an item unit price is not a valid amount');
  });
  it('flags a line total that cannot be stored (DECIMAL(12,2)) and an order without lines', () => {
    expect(importFinancialProblems(ok({ lines: [{ sku: 'S1', quantity: 100000, unitPrice: 9999999999.99 }], subtotal: 9999999999.99, total: 9999999999.99 }))).toContain('an item line total is too large');
    expect(importFinancialProblems(ok({ lines: [] }))).toEqual(['Order has no item lines']);
    expect(importFinancialProblems(null)).toEqual(['Order has no item lines']);
  });
  it('flags missing / NaN figures instead of letting them become 0', () => {
    expect(importFinancialProblems(ok({ total: undefined }))).toContain('total is not a valid amount');
    expect(importFinancialProblems(ok({ subtotal: NaN }))).toContain('subtotal is not a valid amount');
  });
  it('messages are fixed text: no figures, names or phone numbers', () => {
    const msgs = importFinancialProblems(ok({ total: 77777, subtotal: 55555 })).join(' ');
    expect(msgs).not.toMatch(/\d{4}/);
  });
});

describe('the write-time check agrees with the generic-v1 adapter (it never rejects what the adapter accepts)', () => {
  const base = { external_order_id: 'E', customer_name: 'Rahim', customer_phone: '01712345678', shipping_address: 'House 1, Dhaka' };
  const prices = ['0', '0.01', '0.1', '1.15', '4.35', '33.33', '199.50', '450', '9999999.99'];
  const qtys = ['1', '3', '7', '100'];
  const discounts = ['', '0', '0.01', '10.5'];
  const deliveries = ['', '0', '60', '99.99'];
  it('over a grid of prices, quantities, discounts and delivery charges', () => {
    let accepted = 0;
    for (const p of prices) for (const q of qtys) for (const d of discounts) for (const dl of deliveries) {
      const lineCents = Math.round(Number(p) * 100) * Number(q);
      const sub = lineCents;
      const disc = Math.round(Number(d || '0') * 100);
      const del = Math.round(Number(dl || '0') * 100);
      const fmt = (c: number) => (c / 100).toFixed(2);
      const r = genericCsvAdapter.mapRow({ ...base, items: `S1*${q}*${p}`, subtotal: fmt(sub), discount_amount: d, delivery_charge: dl, total: fmt(sub - disc + del) });
      if (r.ok) {
        accepted++;
        expect(importFinancialProblems(r.order)).toEqual([]);
      }
    }
    expect(accepted).toBeGreaterThan(300); // the grid is not vacuous
  });
  it('and for the documented multi-line example with every optional figure', () => {
    const r = genericCsvAdapter.mapRow({ ...base, items: 'TS-RED-M*2*450|CAP-01*1*300', subtotal: '1200', discount_amount: '100', delivery_charge: '60', total: '1160' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(importFinancialProblems(r.order)).toEqual([]);
  });
});

describe('adapter keeps imported financial values exact (11DK pin)', () => {
  const base = { external_order_id: 'E', customer_name: 'Rahim', customer_phone: '01712345678', shipping_address: 'House 1, Dhaka' };
  const map = (o: Record<string, string>) => genericCsvAdapter.mapRow({ ...base, ...o });
  it('keeps quantities and unit prices exactly, including float-trap prices', () => {
    const r = map({ items: 'A*3*1.15|B*7*33.33', subtotal: '236.76', total: '236.76' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.order.lines).toEqual([{ sku: 'A', quantity: 3, unitPrice: 1.15 }, { sku: 'B', quantity: 7, unitPrice: 33.33 }]);
  });
  it.each([
    ['total off by one cent', { items: 'A*2*450', subtotal: '900', total: '900.01' }],
    ['subtotal off by one cent', { items: 'A*2*450', subtotal: '899.99', total: '899.99' }],
    ['discount above subtotal', { items: 'A*2*450', subtotal: '900', discount_amount: '900.01', total: '0' }],
    ['negative amount', { items: 'A*2*450', subtotal: '900', delivery_charge: '-60', total: '840' }],
    ['3 decimals', { items: 'A*2*450', subtotal: '900', delivery_charge: '60.001', total: '960.001' }],
    ['exponent notation', { items: 'A*2*450', subtotal: '9e2', total: '9e2' }],
    ['comma thousands separator', { items: 'A*2*450', subtotal: '1,200', total: '1,200' }],
    ['more than 10 integer digits', { items: 'A*1*10000000000', subtotal: '10000000000', total: '10000000000' }],
    ['quantity zero', { items: 'A*0*450', subtotal: '0', total: '0' }],
    ['fractional quantity', { items: 'A*1.5*450', subtotal: '675', total: '675' }],
    ['blank total', { items: 'A*2*450', subtotal: '900', total: '' }],
  ] as [string, Record<string, string>][])('rejects: %s', (_l, o) => {
    expect(map(o).ok).toBe(false);
  });
});

describe('manual order stock rules are unchanged by the import rules (pure part)', () => {
  const L = (id: string, q: number) => ({ productVariationId: id, quantity: q });
  it('an order with no import marker is never stock-neutral, so it keeps moving stock', () => {
    expect(isStockNeutralOrder({ importSource: null, creationChannel: 'ADMIN' })).toBe(false);
    expect(isStockNeutralOrder({ importSource: null, creationChannel: 'WEBSITE' })).toBe(false);
    expect(isStockNeutralOrder({ importSource: '', creationChannel: null })).toBe(false);
  });
  it('an item edit of a manual order still plans the deduction / restore of the difference', () => {
    expect(planOrderStockDelta([L('v1', 2)], [L('v1', 5)])).toEqual([{ variationId: 'v1', oldQty: 2, newQty: 5, delta: 3 }]);
    expect(planOrderStockDelta([L('v1', 5)], [L('v1', 2)])).toEqual([{ variationId: 'v1', oldQty: 5, newQty: 2, delta: -3 }]);
  });
  it('an imported order plans no stock move at all', () => {
    expect(isStockNeutralOrder({ importSource: 'Shop X' })).toBe(true);
    expect(planOrderStockDelta([L('v1', 2)], [L('v1', 5)], { stockNeutral: true })).toEqual([]);
  });
});
