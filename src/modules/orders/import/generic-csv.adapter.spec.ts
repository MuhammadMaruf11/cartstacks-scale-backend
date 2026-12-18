import { genericCsvAdapter, parseOrderedAt } from './generic-csv.adapter';

const good = {
  external_order_id: 'EXT-1',
  customer_name: 'Rahim',
  customer_phone: '01712345678',
  shipping_address: 'House 1, Road 2, Dhaka',
  items: 'TS-RED-M*2*450|CAP-01*1*300',
  subtotal: '1200',
  discount_amount: '100',
  delivery_charge: '60',
  total: '1160',
};

describe('generic-v1 adapter (pure)', () => {
  it('maps a valid row and keeps source figures verbatim', () => {
    const r = genericCsvAdapter.mapRow({ ...good, external_status: 'shipped', external_payment_status: 'paid' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.order.lines).toEqual([
        { sku: 'TS-RED-M', quantity: 2, unitPrice: 450 },
        { sku: 'CAP-01', quantity: 1, unitPrice: 300 },
      ]);
      expect(r.order.total).toBe(1160);
      // carried as text only
      expect(r.order.externalStatus).toBe('shipped');
      expect(r.order.externalPaymentStatus).toBe('paid');
    }
  });
  it('rejects a total that does not equal subtotal - discount + delivery', () => {
    const r = genericCsvAdapter.mapRow({ ...good, total: '1200' });
    expect(r.ok).toBe(false);
  });
  it('rejects a subtotal that does not match the item lines', () => {
    expect(genericCsvAdapter.mapRow({ ...good, subtotal: '999', total: '959' }).ok).toBe(false);
  });
  it('reports every problem of one row, independently of other rows', () => {
    const r = genericCsvAdapter.mapRow({ ...good, customer_phone: 'abc', items: 'X*0*10', external_order_id: '' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.length).toBeGreaterThanOrEqual(3);
  });
  it('rejects duplicate SKUs inside one order and malformed items', () => {
    expect(genericCsvAdapter.mapRow({ ...good, items: 'A*1*10|a*1*10', subtotal: '20', total: '80', discount_amount: '0', delivery_charge: '60' }).ok).toBe(false);
    expect(genericCsvAdapter.mapRow({ ...good, items: 'A-1-10' }).ok).toBe(false);
  });
  it('does not accept formula-looking amounts', () => {
    expect(genericCsvAdapter.mapRow({ ...good, subtotal: '=1+1' }).ok).toBe(false);
  });
});

// PHASE 11DE - regression tests for confirmed mapping defects in the EXISTING generic-v1 adapter.
const orderedAtOf = (v: string) => {
  const r = genericCsvAdapter.mapRow({ ...good, ordered_at: v });
  return r.ok ? r.order.orderedAt : r.errors;
};
const errorsOf = (over: Record<string, string>) => {
  const r = genericCsvAdapter.mapRow({ ...good, ...over });
  return r.ok ? [] : r.errors;
};

describe('generic-v1 adapter - ordered_at is strict ISO 8601 (11DE)', () => {
  it('accepts the template/sample format and keeps the instant exact (offset applied)', () => {
    expect(orderedAtOf('2026-11-10T14:30:00+06:00')).toBe('2026-11-10T08:30:00.000Z');
    expect(orderedAtOf('2026-11-10T14:30:00Z')).toBe('2026-11-10T14:30:00.000Z');
    expect(orderedAtOf('2026-11-10T14:30:00+0600')).toBe('2026-11-10T08:30:00.000Z');
    expect(orderedAtOf('2026-11-10T14:30:00.123Z')).toBe('2026-11-10T14:30:00.123Z');
    expect(orderedAtOf('2026-11-10 14:30')).toBe('2026-11-10T14:30:00.000Z');
  });
  it('a date or time without an offset is read as UTC, never in the server time zone', () => {
    expect(orderedAtOf('2026-11-10')).toBe('2026-11-10T00:00:00.000Z');
    expect(orderedAtOf('2026-11-10T14:30:00')).toBe('2026-11-10T14:30:00.000Z');
  });
  it('rejects text that Date() used to guess at (numbers, month names, ambiguous d/m/y)', () => {
    for (const v of ['1', 'Nov 5', '03/04/2026', '10-11-2026', 'yesterday', '2026-11', '2026-11-10T25:00:00Z']) {
      const r = genericCsvAdapter.mapRow({ ...good, ordered_at: v });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors.some((e) => e.startsWith('ordered_at'))).toBe(true);
    }
  });
  it('rejects a day that does not exist instead of rolling it into the next month', () => {
    for (const v of ['2026-02-30', '2026-02-29', '2026-04-31', '2026-00-10', '2026-13-01', '2026-11-00']) {
      expect(parseOrderedAt(v)).toBeNull();
    }
    expect(parseOrderedAt('2028-02-29')).toBe('2028-02-29T00:00:00.000Z'); // a real leap day
  });
  it('rejects an impossible time or offset', () => {
    for (const v of ['2026-11-10T24:00:00Z', '2026-11-10T10:60:00Z', '2026-11-10T10:00:60Z', '2026-11-10T10:00:00+15:00', '2026-11-10T10:00:00+06:60']) {
      expect(parseOrderedAt(v)).toBeNull();
    }
  });
  it('empty or blank ordered_at stays optional (null)', () => {
    expect(orderedAtOf('')).toBeNull();
    expect(orderedAtOf('   ')).toBeNull();
    const r = genericCsvAdapter.mapRow({ ...good });
    expect(r.ok && r.order.orderedAt).toBeNull();
  });
});

describe('generic-v1 adapter - customer_phone (11DE)', () => {
  it('still accepts the formats the template and earlier files use', () => {
    for (const v of ['01712345678', '01898-765432', '+8801712345678', '+880 1712 345678', '1234567', ' 01712345678 ']) {
      expect(errorsOf({ customer_phone: v })).toEqual([]);
    }
  });
  it('rejects a line break or tab inside the number (previously accepted by \\s and stored)', () => {
    for (const v of ['0171\n2345678', '0171\t2345678', '0171\r\n2345678']) {
      expect(errorsOf({ customer_phone: v })).toContain('customer_phone is not a valid phone number');
    }
  });
  it('rejects separators that carry fewer than 7 digits, and a trailing separator', () => {
    for (const v of ['0--------', '0 1 2 3 ', '0171234567-', '123456', '+123456', '', 'abc', '01712345678x']) {
      expect(errorsOf({ customer_phone: v })).toContain('customer_phone is not a valid phone number');
    }
  });
  it('keeps the existing 20-character ceiling', () => {
    expect(errorsOf({ customer_phone: '1'.repeat(20) })).toEqual([]);
    expect(errorsOf({ customer_phone: '1'.repeat(21) })).toContain('customer_phone is not a valid phone number');
  });
});

describe('generic-v1 adapter - external_order_id (11DE)', () => {
  it('rejects a line break or control character inside the id (it is the dedupe key)', () => {
    for (const v of ['A\nB', 'A\r\nB', 'A\tB', 'A\u0000B']) {
      expect(errorsOf({ external_order_id: v })).toContain('external_order_id must not contain line breaks or control characters');
    }
  });
  it('still accepts normal ids, trims them, and keeps the empty / too-long messages', () => {
    const r = genericCsvAdapter.mapRow({ ...good, external_order_id: '  DRZ-100245  ' });
    expect(r.ok && r.order.externalOrderId).toBe('DRZ-100245');
    expect(errorsOf({ external_order_id: 'A B/1#2' })).toEqual([]);
    expect(errorsOf({ external_order_id: '' })).toContain('external_order_id is required');
    expect(errorsOf({ external_order_id: 'x'.repeat(121) })).toContain('external_order_id is longer than 120 characters');
  });
});

// Pins of behaviour the audit found CORRECT, so a later change cannot regress it silently.
describe('generic-v1 adapter - audited behaviour that must not change (11DE)', () => {
  it('optional cells left empty or blank default to 0 / null', () => {
    const r = genericCsvAdapter.mapRow({
      ...good, discount_amount: ' ', delivery_charge: '', customer_email: '', external_status: '  ', external_payment_status: '', total: '1200',
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.order.discountAmount).toBe(0);
      expect(r.order.deliveryCharge).toBe(0);
      expect(r.order.customerEmail).toBeNull();
      expect(r.order.externalStatus).toBeNull();
      expect(r.order.externalPaymentStatus).toBeNull();
    }
  });
  it('a trailing "|" is ignored, spaces around parts are trimmed, a leading-zero quantity is read as a whole number', () => {
    const r = genericCsvAdapter.mapRow({ ...good, items: ' TS-RED-M * 02 * 450 | CAP-01*1*300 |', subtotal: '1200' });
    expect(r.ok && r.order.lines).toEqual([
      { sku: 'TS-RED-M', quantity: 2, unitPrice: 450 },
      { sku: 'CAP-01', quantity: 1, unitPrice: 300 },
    ]);
  });
  it('bad quantities, prices and money cells are rejected', () => {
    expect(errorsOf({ items: 'A*2.0*10', subtotal: '20', total: '80' }).some((e) => e.includes('quantity'))).toBe(true);
    expect(errorsOf({ items: 'A*1*.5', subtotal: '0.5', total: '60.5' }).some((e) => e.includes('unit price'))).toBe(true);
    expect(errorsOf({ items: 'A*1*1,200', subtotal: '1200' }).some((e) => e.includes('unit price'))).toBe(true);
    expect(errorsOf({ subtotal: '' })).toContain('subtotal is required');
    expect(errorsOf({ total: '' })).toContain('total is required');
    expect(errorsOf({ discount_amount: '-100' }).some((e) => e.startsWith('discount_amount'))).toBe(true);
    expect(errorsOf({ delivery_charge: '60.005' }).some((e) => e.startsWith('delivery_charge'))).toBe(true);
  });
  it('decimal line totals reconcile without float drift (3 x 0.10 = 0.30)', () => {
    const r = genericCsvAdapter.mapRow({ ...good, items: 'A*3*0.10', subtotal: '0.30', discount_amount: '0', delivery_charge: '0', total: '0.30' });
    expect(r.ok).toBe(true);
  });
  it('external status words are kept as text only (max 60 chars) and never change the validation outcome', () => {
    const r = genericCsvAdapter.mapRow({ ...good, external_status: 'x'.repeat(70), external_payment_status: 'Cash on delivery' });
    expect(r.ok && r.order.externalStatus).toBe('x'.repeat(60));
    expect(r.ok && r.order.externalPaymentStatus).toBe('Cash on delivery');
  });
});
