import {
  addressSnapshotProblems,
  buildAddressSnapshot,
  classifyOrderKind,
  computeTotals,
  customerProblems,
  externalOrderIdProblem,
  immutableFieldsPresent,
  lineProblems,
  orderKindWhere,
  pricingFieldsTouched,
  sameJson,
  sourceNameProblem,
  thirdPartyMoneyEditBlocker,
  validateThirdPartyCreate,
  validateThirdPartyPatchFields,
} from './order-crud.util';
import { isStockNeutralOrder } from '../order-stock-delta.util';

// PHASE 11EB - pure rules of the order CRUD APIs. No Nest, no Prisma, no database.

const goodOrder = () => ({
  sourceName: 'Daraz BD',
  sourcePlatform: 'OTHER',
  externalOrderId: 'DZ-1001',
  customerName: 'Rahim Uddin',
  customerPhone: '+8801711000000',
  customerEmail: 'rahim@example.com',
  shippingAddress: 'House 5, Road 3, Dhanmondi, Dhaka',
  items: [
    { sku: 'TS-RED-M', quantity: 2, unitPrice: 450 },
    { productVariationId: 'v-2', quantity: 1, unitPrice: 300.5 },
  ],
  discountAmount: 50,
  deliveryCharge: 60,
});

describe('order kind (website vs third-party)', () => {
  it('importSource marks a third-party order', () => {
    expect(classifyOrderKind({ importSource: 'Daraz BD', creationChannel: null })).toBe('THIRD_PARTY');
  });
  it('creationChannel CSV_IMPORT or THIRD_PARTY marks a third-party order even without importSource', () => {
    expect(classifyOrderKind({ importSource: null, creationChannel: 'CSV_IMPORT' })).toBe('THIRD_PARTY');
    expect(classifyOrderKind({ importSource: null, creationChannel: 'THIRD_PARTY' })).toBe('THIRD_PARTY');
  });
  it('storefront, admin and legacy (NULL channel) orders are website orders', () => {
    expect(classifyOrderKind({ importSource: null, creationChannel: 'WEBSITE' })).toBe('WEBSITE');
    expect(classifyOrderKind({ importSource: null, creationChannel: 'ADMIN' })).toBe('WEBSITE');
    expect(classifyOrderKind({ importSource: null, creationChannel: null })).toBe('WEBSITE');
    expect(classifyOrderKind({})).toBe('WEBSITE');
  });
  it('the two list filters are complementary and the website one keeps NULL-channel legacy orders', () => {
    expect(orderKindWhere('THIRD_PARTY')).toEqual({
      OR: [{ importSource: { not: null } }, { creationChannel: { in: ['CSV_IMPORT', 'THIRD_PARTY'] } }],
    });
    // `creationChannel NOT IN (...)` alone is never true for NULL, so the explicit NULL branch is required
    expect(orderKindWhere('WEBSITE')).toEqual({
      importSource: null,
      OR: [{ creationChannel: null }, { creationChannel: { notIn: ['CSV_IMPORT', 'THIRD_PARTY'] } }],
    });
  });
});

describe('customer and address fields', () => {
  it('accepts a complete valid customer', () => {
    expect(customerProblems(goodOrder(), true)).toEqual([]);
  });
  it.each([
    ['name missing', { customerName: ' ' }, 'customerName is required'],
    ['name too long', { customerName: 'x'.repeat(121) }, 'customerName is longer than 120 characters'],
    ['phone letters', { customerPhone: 'abc' }, 'customerPhone is not a valid phone number'],
    ['phone too few digits', { customerPhone: '0-1-2-3' }, 'customerPhone is not a valid phone number'],
    ['phone with tab', { customerPhone: '01711\t000000' }, 'customerPhone is not a valid phone number'],
    ['bad email', { customerEmail: 'nope' }, 'customerEmail is not a valid email address'],
    ['address too short', { shippingAddress: 'abc' }, 'shippingAddress is too short'],
    ['address too long', { shippingAddress: 'a'.repeat(501) }, 'shippingAddress is longer than 500 characters'],
  ])('rejects %s', (_n, patch, msg) => {
    expect(customerProblems({ ...goodOrder(), ...(patch as object) }, true)).toContain(msg);
  });
  it('on a partial edit only the fields that are present are checked', () => {
    expect(customerProblems({ customerEmail: 'a@b.co' }, false)).toEqual([]);
    expect(customerProblems({ customerPhone: 'bad' }, false)).toEqual(['customerPhone is not a valid phone number']);
  });
  it('structured address keeps only known keys, trimmed, empties dropped; null when nothing is left', () => {
    expect(buildAddressSnapshot({ division: ' Dhaka ', district: '', area: 'Dhanmondi', evil: 'x' })).toEqual({ division: 'Dhaka', area: 'Dhanmondi' });
    expect(buildAddressSnapshot({ division: ' ' })).toBeNull();
    expect(buildAddressSnapshot('x')).toBeNull();
    expect(buildAddressSnapshot(['a'])).toBeNull();
  });
  it('structured address problems', () => {
    expect(addressSnapshotProblems(undefined)).toEqual([]);
    expect(addressSnapshotProblems({ division: 'Dhaka' })).toEqual([]);
    expect(addressSnapshotProblems({ country: 'BD' })).toEqual(['shippingAddressSnapshot.country is not a supported field']);
    expect(addressSnapshotProblems({ area: 5 })).toEqual(['shippingAddressSnapshot.area must be text']);
    expect(addressSnapshotProblems({ area: 'x'.repeat(101) })).toEqual(['shippingAddressSnapshot.area is longer than 100 characters']);
    expect(addressSnapshotProblems('x')).toEqual(['shippingAddressSnapshot must be an object']);
  });
  it('source name and external id rules match the CSV importer', () => {
    expect(sourceNameProblem('Daraz BD')).toBeNull();
    expect(sourceNameProblem('ab')).not.toBeNull();
    expect(sourceNameProblem('-bad')).not.toBeNull();
    expect(sourceNameProblem('x'.repeat(61))).not.toBeNull();
    expect(externalOrderIdProblem('DZ-1')).toBeNull();
    expect(externalOrderIdProblem('')).toBe('externalOrderId is required');
    expect(externalOrderIdProblem('a\nb')).toMatch(/control characters/);
    expect(externalOrderIdProblem('x'.repeat(121))).toMatch(/longer than 120/);
  });
});

describe('lines', () => {
  it('a valid mix of sku and variation-id lines passes', () => {
    expect(lineProblems(goodOrder().items)).toEqual([]);
  });
  it('rejects empty, missing identifier, both identifiers, duplicate, bad quantity, bad price, too many lines', () => {
    expect(lineProblems([])).toEqual(['Order has no item lines']);
    expect(lineProblems(undefined)).toEqual(['Order has no item lines']);
    expect(lineProblems([{ quantity: 1, unitPrice: 1 }])).toContain('each line needs exactly one of productVariationId or sku');
    expect(lineProblems([{ sku: 'A', productVariationId: 'v', quantity: 1, unitPrice: 1 }])).toContain('each line needs exactly one of productVariationId or sku');
    expect(lineProblems([{ sku: 'A', quantity: 1, unitPrice: 1 }, { sku: ' a ', quantity: 1, unitPrice: 1 }])).toContain('the same variation appears more than once; combine the quantities');
    expect(lineProblems([{ sku: 'A', quantity: 0, unitPrice: 1 }])).toContain('a line quantity must be a whole number from 1 to 100000');
    expect(lineProblems([{ sku: 'A', quantity: 1.5, unitPrice: 1 }])).toContain('a line quantity must be a whole number from 1 to 100000');
    expect(lineProblems([{ sku: 'A', quantity: 100001, unitPrice: 1 }])).toContain('a line quantity must be a whole number from 1 to 100000');
    expect(lineProblems([{ sku: 'A', quantity: 1, unitPrice: -1 }])).toContain('a line unitPrice is not a valid amount');
    expect(lineProblems([{ sku: 'A', quantity: 1, unitPrice: 1.005 }])).toContain('a line unitPrice is not a valid amount');
    expect(lineProblems([{ sku: 'A', quantity: 1, unitPrice: NaN }])).toContain('a line unitPrice is not a valid amount');
    const many = Array.from({ length: 51 }, (_, i) => ({ sku: `S${i}`, quantity: 1, unitPrice: 1 }));
    expect(lineProblems(many)).toContain('An order can have at most 50 lines');
  });
});

describe('totals are derived on the server in exact cents', () => {
  it('subtotal, discount, delivery and total', () => {
    const r = computeTotals([{ quantity: 2, unitPrice: 450 }, { quantity: 1, unitPrice: 300.5 }], 50, 60);
    expect(r.problems).toEqual([]);
    expect(r.totals).toEqual({ subtotal: 1200.5, discountAmount: 50, deliveryCharge: 60, total: 1210.5 });
  });
  it('is not fooled by binary floating point (0.1 * 3, 19.99 * 3)', () => {
    expect(computeTotals([{ quantity: 3, unitPrice: 0.1 }], 0, 0).totals).toEqual({ subtotal: 0.3, discountAmount: 0, deliveryCharge: 0, total: 0.3 });
    expect(computeTotals([{ quantity: 3, unitPrice: 19.99 }], 0, 0).totals!.subtotal).toBe(59.97);
  });
  it('discount and delivery default to 0', () => {
    expect(computeTotals([{ quantity: 1, unitPrice: 10 }], undefined, undefined).totals!.total).toBe(10);
  });
  it('a declared total is only a cross-check and must match', () => {
    expect(computeTotals([{ quantity: 1, unitPrice: 100 }], 10, 5, 95).problems).toEqual([]);
    expect(computeTotals([{ quantity: 1, unitPrice: 100 }], 10, 5, 96).problems).toContain('total must equal subtotal - discountAmount + deliveryCharge');
    expect(computeTotals([{ quantity: 1, unitPrice: 100 }], 10, 5, 96).totals).toBeNull();
  });
  it('rejects a discount larger than the subtotal and amounts that do not fit DECIMAL(12,2)', () => {
    expect(computeTotals([{ quantity: 1, unitPrice: 100 }], 100.01, 0).problems).toContain('discount_amount is greater than subtotal');
    expect(computeTotals([{ quantity: 1, unitPrice: 100 }], 0, 1e12).totals).toBeNull();
    expect(computeTotals([{ quantity: 2, unitPrice: 9_999_999_999.99 }], 0, 0).totals).toBeNull();
  });
  it('rejects an invalid discount / delivery amount', () => {
    expect(computeTotals([{ quantity: 1, unitPrice: 10 }], -1, 0).problems).toEqual(['discountAmount is not a valid amount']);
    expect(computeTotals([{ quantity: 1, unitPrice: 10 }], 0, 0.001).problems).toEqual(['deliveryCharge is not a valid amount']);
  });
});

describe('validateThirdPartyCreate', () => {
  it('normalises a valid order and computes its totals', () => {
    const { problems, value } = validateThirdPartyCreate({ ...goodOrder(), sourceName: '  Daraz BD ', externalOrderId: ' DZ-1001 ', shippingAddressSnapshot: { division: 'Dhaka', area: ' ' }, paymentMethod: ' bKash ' });
    expect(problems).toEqual([]);
    expect(value!.sourceName).toBe('Daraz BD');
    expect(value!.externalOrderId).toBe('DZ-1001');
    expect(value!.shippingAddressSnapshot).toEqual({ division: 'Dhaka' });
    expect(value!.paymentMethod).toBe('bKash');
    expect(value!.totals).toEqual({ subtotal: 1200.5, discountAmount: 50, deliveryCharge: 60, total: 1210.5 });
    expect(value!.lines).toEqual([
      { productVariationId: null, sku: 'TS-RED-M', quantity: 2, unitPrice: 450 },
      { productVariationId: 'v-2', sku: null, quantity: 1, unitPrice: 300.5 },
    ]);
  });
  it('defaults the platform to OTHER and rejects BIKUBUY (reserved for website orders)', () => {
    expect(validateThirdPartyCreate({ ...goodOrder(), sourcePlatform: undefined }).value!.sourcePlatform).toBe('OTHER');
    const r = validateThirdPartyCreate({ ...goodOrder(), sourcePlatform: 'BIKUBUY' });
    expect(r.value).toBeUndefined();
    expect(r.problems[0]).toMatch(/website channel is reserved/);
  });
  it('reports every problem at once and never returns a value', () => {
    const r = validateThirdPartyCreate({ sourceName: 'x', externalOrderId: '', customerName: '', customerPhone: 'z', shippingAddress: '', items: [] });
    expect(r.value).toBeUndefined();
    expect(r.problems.length).toBeGreaterThanOrEqual(6);
  });
  it('a total that disagrees with the lines is rejected', () => {
    const r = validateThirdPartyCreate({ ...goodOrder(), total: 1 });
    expect(r.value).toBeUndefined();
    expect(r.problems).toContain('total must equal subtotal - discountAmount + deliveryCharge');
  });
  it('problem texts never contain customer data', () => {
    const r = validateThirdPartyCreate({ ...goodOrder(), customerPhone: 'SECRET-PHONE', customerName: '', shippingAddress: 'x' });
    expect(JSON.stringify(r.problems)).not.toMatch(/SECRET-PHONE/);
  });
});

describe('patch rules', () => {
  it('only present fields are validated', () => {
    expect(validateThirdPartyPatchFields({ customerName: 'New Name' })).toEqual([]);
    expect(validateThirdPartyPatchFields({ customerPhone: 'bad' })).toEqual(['customerPhone is not a valid phone number']);
    expect(validateThirdPartyPatchFields({ sourcePlatform: 'BIKUBUY' })[0]).toMatch(/reserved/);
    expect(validateThirdPartyPatchFields({ items: [] })).toEqual(['Order has no item lines']);
  });
  it('identity / Bikubuy-state / ownership fields cannot be sent', () => {
    expect(immutableFieldsPresent({ customerName: 'a' })).toEqual([]);
    expect(immutableFieldsPresent({ sourceName: 'x', importSource: 'y', externalOrderId: 'z', customerId: 'c', status: 'PAID', paymentStatus: 'PAID', creationChannel: 'WEBSITE', subtotal: 1, platformFee: 1 }).sort()).toEqual(
      ['creationChannel', 'customerId', 'externalOrderId', 'importSource', 'paymentStatus', 'platformFee', 'sourceName', 'status', 'subtotal'].sort(),
    );
    expect(immutableFieldsPresent(null)).toEqual([]);
  });
  it('items / discount / delivery are the pricing fields that need orders.edit_pricing', () => {
    expect(pricingFieldsTouched({})).toEqual([]);
    expect(pricingFieldsTouched({ items: [{}] })).toEqual(['items']);
    expect(pricingFieldsTouched({ discountAmount: 0, deliveryCharge: 0 })).toEqual(['discountAmount', 'deliveryCharge']);
  });
  it('sameJson compares structurally and treats undefined and null alike', () => {
    expect(sameJson({ a: 1 }, { a: 1 })).toBe(true);
    expect(sameJson({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameJson(undefined, null)).toBe(true);
  });
});

describe('when the lines / money of a third-party order may still be edited', () => {
  const ok = { status: 'PENDING', paymentStatus: 'UNPAID', hasInvoice: false, paymentCount: 0 };
  it.each(['PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP'])('%s is editable', (status) => {
    expect(thirdPartyMoneyEditBlocker({ ...ok, status })).toBeNull();
  });
  it.each(['SHIPPED', 'COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY'])('%s is not editable', (status) => {
    expect(thirdPartyMoneyEditBlocker({ ...ok, status })).toMatch(/can only be edited while the order is/);
  });
  it('an issued invoice, a paid / partially paid order or any payment row blocks editing', () => {
    expect(thirdPartyMoneyEditBlocker({ ...ok, hasInvoice: true })).toMatch(/invoice/);
    expect(thirdPartyMoneyEditBlocker({ ...ok, paymentStatus: 'PAID' })).toMatch(/payment is already recorded/);
    expect(thirdPartyMoneyEditBlocker({ ...ok, paymentStatus: 'PARTIALLY_PAID' })).toMatch(/payment is already recorded/);
    expect(thirdPartyMoneyEditBlocker({ ...ok, paymentCount: 1 })).toMatch(/payment is already recorded/);
  });
});

describe('stock neutrality of third-party orders', () => {
  it('importSource, CSV_IMPORT and THIRD_PARTY orders never move Bikubuy stock; website orders do', () => {
    expect(isStockNeutralOrder({ importSource: 'Daraz BD' })).toBe(true);
    expect(isStockNeutralOrder({ creationChannel: 'CSV_IMPORT' })).toBe(true);
    expect(isStockNeutralOrder({ creationChannel: 'THIRD_PARTY' })).toBe(true);
    expect(isStockNeutralOrder({ creationChannel: 'WEBSITE' })).toBe(false);
    expect(isStockNeutralOrder({ creationChannel: 'ADMIN', importSource: null })).toBe(false);
    expect(isStockNeutralOrder({})).toBe(false);
  });
});

// PHASE 11EF - the platform fee stored on an order is carried into every recomputed total
describe('00G: the Super Admin override window waives ONLY the issued-invoice rule of a third-party edit', () => {
  const ok = { status: 'PROCESSING', paymentStatus: 'UNPAID', hasInvoice: true, paymentCount: 0 };
  it('without the window an issued invoice blocks editing', () => {
    expect(thirdPartyMoneyEditBlocker(ok)).toMatch(/invoice/);
    expect(thirdPartyMoneyEditBlocker(ok, {})).toMatch(/invoice/);
    expect(thirdPartyMoneyEditBlocker(ok, { superAdminOverrideWindow: false })).toMatch(/invoice/);
  });
  it('with the window the invoice no longer blocks', () => {
    expect(thirdPartyMoneyEditBlocker(ok, { superAdminOverrideWindow: true })).toBeNull();
  });
  it('the window never lifts the payment rule', () => {
    expect(thirdPartyMoneyEditBlocker({ ...ok, paymentStatus: 'PAID' }, { superAdminOverrideWindow: true })).toMatch(/payment is already recorded/);
    expect(thirdPartyMoneyEditBlocker({ ...ok, paymentStatus: 'PARTIALLY_PAID' }, { superAdminOverrideWindow: true })).toMatch(/payment is already recorded/);
    expect(thirdPartyMoneyEditBlocker({ ...ok, paymentCount: 1 }, { superAdminOverrideWindow: true })).toMatch(/payment is already recorded/);
  });
  it('the window never lifts the status rule', () => {
    for (const status of ['SHIPPED', 'COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY']) {
      expect(thirdPartyMoneyEditBlocker({ ...ok, status }, { superAdminOverrideWindow: true })).toMatch(/can only be edited while the order is/);
    }
  });
});

describe('computeTotals with a platform fee (11EF)', () => {
  it('default fee 0 keeps the old behaviour and message', () => {
    expect(computeTotals([{ quantity: 2, unitPrice: 450 }], 100, 60).totals?.total).toBe(860);
    expect(computeTotals([{ quantity: 2, unitPrice: 450 }], 100, 60, 999).problems).toContain('total must equal subtotal - discountAmount + deliveryCharge');
  });
  it('adds the fee to the total and accepts a matching declared total', () => {
    const r = computeTotals([{ quantity: 2, unitPrice: 450 }], 100, 60, 880, 20);
    expect(r.problems).toEqual([]);
    expect(r.totals?.total).toBe(880);
  });
  it('rejects a declared total that leaves the fee out', () => {
    const r = computeTotals([{ quantity: 2, unitPrice: 450 }], 100, 60, 860, 20);
    expect(r.problems).toContain('total must equal subtotal - discountAmount + deliveryCharge + platformFee');
  });
});
