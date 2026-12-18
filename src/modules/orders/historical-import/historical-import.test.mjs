// PHASE 08A — pure tests for the historical order import core (options, dataset parsing, mapping, product / customer resolution and
// the transactional writer against an in-memory database that REJECTS any model the import must never touch).
// Run: node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/orders/historical-import/historical-import.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHistoricalOptions, DEFAULT_STATUS_MAP, importSourceFor, batchSourceFor, historicalLimits } from './historical-import.options.ts';
import { parseHistoricalDataset, HistoricalDatasetError, pickField } from './historical-import.dataset.ts';
import { mapHistoricalOrder, parseMoneyCents, parseLegacyDate, historicalOrderNumber } from './historical-import.mapper.ts';
import { writeHistoricalOrder, assertWritable, HistoricalDuplicateError, HistoricalRowError, findExistingHistorical } from './historical-import.writer.ts';
import { HISTORICAL_IMPORT_SOURCE, resolveIsHistoricalOrder } from '../order-historical.util.ts';
import { historicalImportSample } from './historical-import.sample.ts';

const NOW = new Date('2026-12-03T05:00:00Z');
const opts = (extra = {}) => {
  const r = parseHistoricalOptions({ sourceKey: 'oldshop', utcOffset: '+06:00', ...extra });
  assert.ok(r.ok, JSON.stringify(r.errors));
  return r.options;
};
const buf = (o) => Buffer.from(JSON.stringify(o));
const sliceOf = (bundle, i = 0, o = opts()) => parseHistoricalDataset(buf(bundle), o).slices[i];
const mapSample = (i, extra = {}, bundle = historicalImportSample()) => mapHistoricalOrder(sliceOf(bundle, i, opts(extra)), opts(extra), NOW);

// ------------------------------------------------------------------------------------------------ options
test('options: defaults, normalisation and source naming', () => {
  const o = opts();
  assert.equal(o.orderNumberPrefix, 'LEG');
  assert.equal(o.linkCustomers, 'EMAIL');
  assert.equal(o.recordPayments, false, 'payment ledger rows are opt-in');
  assert.equal(o.unmatchedProducts, 'PLACEHOLDER');
  assert.equal(importSourceFor(o), 'bikubuy-historical-import'); assert.equal(batchSourceFor(o), 'legacy-oldshop');
});
test('options: unknown keys, bad values and prototype tricks are rejected with clear messages', () => {
  const bad = (x) => { const r = parseHistoricalOptions(x); assert.equal(r.ok, false); return r.errors.join('|'); };
  assert.match(bad({ sourceKey: 'x' }), /sourceKey is required/);
  assert.match(bad({ sourceKey: 'oldshop', typo: 1 }), /Unknown option "typo"/);
  assert.match(bad({ sourceKey: 'oldshop', utcOffset: '+6' }), /utcOffset/);
  assert.match(bad({ sourceKey: 'oldshop', statusMap: { x: 'DONE' } }), /statusMap/);
  assert.match(bad({ sourceKey: 'oldshop', linkCustomers: 'PHONE' }), /linkCustomers/);
  assert.match(bad({ sourceKey: 'oldshop', fields: { nope: {} } }), /unknown table/);
  assert.match(bad({ sourceKey: 'oldshop', fields: { orders: { nope: 'a' } } }), /unknown field/);
  assert.match(bad({ sourceKey: 'oldshop', fields: { orders: { id: '__proto__.x' } } }), /plain column/);
  assert.match(bad('x'), /JSON object/);
  assert.match(bad(JSON.parse('{"sourceKey":"oldshop","statusMap":{"__proto__":"PENDING"}}')), /invalid legacy value/);
  assert.equal({}.polluted, undefined);
});
test('options: status words are normalised and merged over the defaults', () => {
  const o = opts({ statusMap: { '3': 'COMPLETED', ' On-Hold ': 'CONFIRMED' } });
  assert.equal(o.statusMap['3'], 'COMPLETED');
  assert.equal(o.statusMap['on hold'], 'CONFIRMED');
});

// ------------------------------------------------------------------------------------------------ dataset
test('dataset: a bundle is joined into self-contained slices', () => {
  const ds = parseHistoricalDataset(buf(historicalImportSample()), opts());
  assert.equal(ds.slices.length, 2);
  const s = ds.slices[0];
  assert.equal(s.items.length, 2);
  assert.equal(s.customer.name, 'Rahim Uddin');
  assert.equal(s.address.city, 'Dhaka');
  assert.equal(s.payments.length, 1);
  assert.equal(s.shipments[0].courier, 'Pathao');
  assert.ok(s.products['11'] && !s.products['404']);
  assert.equal(s.tables.customers, true);
  assert.equal(ds.slices[1].customer, null, 'customer 999 is not in the customers table');
  assert.match(ds.fileHash, /^[0-9a-f]{64}$/);
  assert.equal(ds.fileHash, parseHistoricalDataset(buf(historicalImportSample()), opts()).fileHash);
});
test('dataset: bare array with nested items, NDJSON, single object and BOM', () => {
  const nested = [{ id: 5, items: [{ sku: 'A', qty: 1, price: 10 }], payments: [{ amount: 10, status: 'paid' }] }];
  const a = parseHistoricalDataset(buf(nested), opts()).slices[0];
  assert.equal(a.items.length, 1); assert.equal(a.payments.length, 1);
  const nd = parseHistoricalDataset(Buffer.from('﻿{"id":1}\n{"id":2}\n'), opts());
  assert.equal(nd.slices.length, 2);
  assert.equal(parseHistoricalDataset(Buffer.from('{"id":9}'), opts()).slices.length, 1);
});
test('dataset: malformed uploads fail with a clear message', () => {
  const fail = (b, re) => assert.throws(() => parseHistoricalDataset(b, opts()), (e) => e instanceof HistoricalDatasetError && re.test(e.message));
  fail(undefined, /No file/);
  fail(Buffer.from(''), /No file/);
  fail(Buffer.from('hello'), /JSON bundle/);
  fail(Buffer.from('[1,2]'), /only objects/);
  fail(Buffer.from('{"orders":[]}'), /no orders/);
  fail(Buffer.from('{"orders":{}}'), /must be an array/);
  fail(Buffer.from('{"id":1}\n{bad'), /Line 2/);
  fail(buf({ orders: Array.from({ length: 5001 }, (_, i) => ({ id: i })) }), /limit is 5000/);
});
test('dataset: field lookup is case-insensitive, dotted and never reads the prototype', () => {
  assert.equal(pickField({ Billing: { Email: 'a@b.co' } }, ['billing.email']), 'a@b.co');
  assert.equal(pickField({ a: '  ', b: 'x' }, ['a', 'b']), 'x');
  assert.equal(pickField({}, ['constructor']), undefined);
  assert.equal(pickField({}, ['__proto__.polluted']), undefined);
});

// ------------------------------------------------------------------------------------------------ scalars
test('money: plain numbers and strings pass; ambiguous / negative / 3-decimal values do not', () => {
  assert.equal(parseMoneyCents(2400), 240000);
  assert.equal(parseMoneyCents('1,250.50'), 125050);
  assert.equal(parseMoneyCents('৳ 99'), 9900);
  assert.equal(parseMoneyCents(0.1 + 0.2), 30);
  assert.equal(parseMoneyCents(undefined), undefined);
  assert.equal(parseMoneyCents(''), undefined);
  for (const bad of [-1, '1.234', '12abc', NaN, '1,2,3', {}, 1e12]) assert.equal(parseMoneyCents(bad), null, String(bad));
});
test('dates: zone-less text uses the configured offset; ambiguous formats and zero dates are rejected', () => {
  assert.equal(parseLegacyDate('2023-04-18 14:30:00', '+06:00').toISOString(), '2023-04-18T08:30:00.000Z');
  assert.equal(parseLegacyDate('2023-04-18T14:30:00Z', '+06:00').toISOString(), '2023-04-18T14:30:00.000Z');
  assert.equal(parseLegacyDate('2023-04-18T14:30:00+0600', '+00:00').toISOString(), '2023-04-18T08:30:00.000Z');
  assert.equal(parseLegacyDate('2023-04-18', '+06:00').toISOString(), '2023-04-17T18:00:00.000Z');
  assert.equal(parseLegacyDate(1681831800, '+00:00').toISOString(), '2023-04-18T15:30:00.000Z');
  assert.equal(parseLegacyDate('04/05/2023', '+00:00'), null);
  assert.equal(parseLegacyDate('0000-00-00 00:00:00', '+00:00'), null);
  assert.equal(parseLegacyDate('2023-02-31 10:00:00', '+00:00'), null);
  assert.equal(parseLegacyDate('2023-02-31T10:00:00Z', '+00:00'), null);
  assert.equal(parseLegacyDate('2023-04-18 25:00:00', '+00:00'), null);
});
test('order numbers: deterministic, prefixed, sanitised, never longer than 64', () => {
  assert.deepEqual(historicalOrderNumber('LEG', '1001'), { orderNumber: 'LEG-1001', sanitized: false });
  const s = historicalOrderNumber('LEG', 'A 1/2 <x>');
  assert.match(s.orderNumber, /^LEG-A-1\/2-x$/); assert.equal(s.sanitized, true);
  const long = historicalOrderNumber('LEG', 'x'.repeat(200));
  assert.ok(long.orderNumber.length <= 64);
  assert.notEqual(long.orderNumber, historicalOrderNumber('LEG', 'x'.repeat(199) + 'y').orderNumber);
});

// ------------------------------------------------------------------------------------------------ mapping
test('mapping: a complete legacy order keeps its original date, mapped statuses, amounts and every legacy reference', () => {
  const r = mapSample(0);
  assert.ok(r.ok, JSON.stringify(r.errors));
  const o = r.order;
  assert.equal(o.createdAt, '2023-04-18T08:30:00.000Z', '14:30 at +06:00');
  assert.equal(o.status, 'COMPLETED'); assert.equal(o.legacyStatus, 'Complete');
  assert.equal(o.paymentStatus, 'PAID'); assert.equal(o.legacyPaymentStatus, 'Paid');
  assert.deepEqual([o.subtotal, o.discountAmount, o.deliveryCharge, o.platformFee, o.total], [2500, 200, 100, 0, 2400]);
  assert.equal(o.orderNumber, 'LEG-1001'); assert.equal(o.externalOrderNumber, '1001'); assert.equal(o.legacyOrderId, '1001');
  assert.equal(o.importSource, 'bikubuy-historical-import');
  assert.equal(o.customer.name, 'Rahim Uddin'); assert.equal(o.customer.email, 'rahim@example.com'); assert.equal(o.customer.legacyId, '7');
  assert.equal(o.shippingAddress, 'House 12, Road 5, Dhaka, Dhaka, 1212, Bangladesh');
  assert.equal(o.shippingAddressSnapshot.city, 'Dhaka'); assert.equal(o.shippingAddressSnapshot.source, 'legacy-import');
  assert.equal(o.couponCode, 'SPRING'); assert.equal(o.paymentMethod, 'bKash');
  assert.deepEqual(o.shipping, { courierName: 'Pathao', consignmentId: 'CN-77', trackingNumber: 'TRK-77', trackingUrl: null, courierStatus: 'Delivered' });
  assert.equal(o.lines.length, 2);
  assert.equal(o.lines[0].legacySku, 'TSHIRT-BLK-M'); assert.deepEqual(o.lines[0].skuCandidates, ['TSHIRT-BLK-M', 'TSHIRT']);
  assert.equal(o.lines[0].variationLabel, 'Black / M'); assert.equal(o.lines[0].lineTotal, 2000);
  assert.deepEqual(o.payments[0], { legacyId: '9001', method: 'bKash', amount: 2400, status: 'PAID', paidAt: '2023-04-18T08:35:00.000Z', txnRef: 'TX123' });
});
test('mapping: a deleted customer and a deleted product are warnings, never errors', () => {
  const r = mapSample(1);
  assert.ok(r.ok, JSON.stringify(r.errors));
  const codes = r.order.warnings.map((w) => w.code);
  assert.ok(codes.includes('CUSTOMER_RECORD_NOT_FOUND'));
  assert.ok(codes.includes('LEGACY_PRODUCT_DELETED'));
  assert.equal(r.order.customer.name, 'Walk-in Guest', 'details stored on the order are used');
  assert.equal(r.order.status, 'CANCELLED');
  assert.equal(r.order.paymentStatus, 'UNPAID');
  assert.equal(r.order.lines[0].name, 'Discontinued mug');
  assert.equal(r.order.lines[0].legacySku, null);
});
test('mapping: no customer data at all still imports, with placeholders and warnings', () => {
  const r = mapHistoricalOrder(sliceOf({ orders: [{ id: 1, created_at: '2022-01-01 10:00:00', status: 'delivered', items: [{ name: 'X', qty: 1, price: 10 }], total: 10 }] }), opts(), NOW);
  assert.ok(r.ok, JSON.stringify(r.errors));
  assert.equal(r.order.customer.name, 'Legacy customer'); assert.equal(r.order.customer.phone, ''); assert.equal(r.order.customer.email, null);
  const codes = r.order.warnings.map((w) => w.code);
  for (const c of ['CUSTOMER_NAME_MISSING', 'CUSTOMER_PHONE_MISSING', 'ADDRESS_MISSING', 'PAYMENT_STATUS_MISSING', 'SUBTOTAL_COMPUTED']) assert.ok(codes.includes(c), c);
  assert.equal(r.order.paymentStatus, 'UNPAID');
});
test('mapping: row-level errors are specific and never contain customer data', () => {
  const bundle = { orders: [
    { id: 1, created_at: '2022-01-01 10:00:00', status: 'weird', customer_name: 'SECRET NAME', customer_phone: '01999999999', billing_email: 'secret@x.com', shipping_address: 'SECRET STREET', items: [{ qty: 1.5, price: 10 }], total: 10 },
    { created_at: '2022-01-01', status: 'done', items: [{ qty: 1, price: 1 }] },
    { id: 3, created_at: 'yesterday', status: 'done', items: [] },
    { id: 4, created_at: '2999-01-01 00:00:00', status: 'done', items: [{ qty: 1, price: 5 }], total: 5 },
    { id: 5, created_at: '1980-01-01 00:00:00', status: 'done', items: [{ qty: 1, price: 5 }], total: 5 },
    { id: 6, created_at: '2022-01-01', status: 'done', total: 999, items: [{ qty: 2, price: 10, total: 25 }] },
    { id: 7, created_at: '2022-01-01', status: 'done', total: 999, subtotal: 20, items: [{ qty: 2, price: 10 }] },
    { id: 8, created_at: '2022-01-01', status: 'done', discount: 50, items: [{ qty: 1, price: 10 }] },
    { id: 9, created_at: '2022-01-01', payment_status: 'on the moon', items: [{ qty: 1, price: 10 }] },
  ] };
  const ds = parseHistoricalDataset(buf(bundle), opts());
  const res = ds.slices.map((s) => mapHistoricalOrder(s, opts(), NOW));
  assert.ok(res.every((r) => !r.ok));
  const msg = (i) => res[i].errors.join(' | ');
  assert.match(msg(0), /status "weird" is not mapped/); assert.match(msg(0), /Line 1: quantity must be a whole number/);
  assert.match(msg(1), /no usable legacy id/);
  assert.match(msg(2), /not a recognised date/); assert.match(msg(2), /no item lines/);
  assert.match(msg(3), /in the future/);
  assert.match(msg(4), /before 1990/);
  assert.match(msg(5), /line total does not equal price × quantity/);
  assert.match(msg(6), /Subtotal \(20\.00\) does not equal|Total \(999\.00\) does not equal subtotal/);
  assert.match(msg(7), /Discount is greater than the subtotal/);
  assert.match(msg(8), /Order status is missing/); assert.match(msg(8), /Payment status "on the moon" is not mapped/);
  assert.equal(res[1].legacyOrderId, null);
  const all = JSON.stringify(res.map((r) => r.errors));
  for (const secret of ['SECRET NAME', '01999999999', 'secret@x.com', 'SECRET STREET']) assert.ok(!all.includes(secret));
});
test('mapping: a missing total is computed with a warning', () => {
  const r = mapHistoricalOrder(sliceOf({ orders: [{ id: 1, created_at: '2022-01-01', status: 'done', shipping: 50, items: [{ qty: 2, price: 100 }] }] }), opts(), NOW);
  assert.ok(r.ok, JSON.stringify(r.errors)); assert.equal(r.order.total, 250);
  assert.ok(r.order.warnings.some((w) => w.code === 'TOTAL_COMPUTED'));
});
test('mapping: legacy words that collide with Object.prototype members are never resolved through it', () => {
  const r = mapHistoricalOrder(sliceOf({ orders: [{ id: 1, created_at: '2022-01-01', status: 'constructor', items: [{ qty: 1, price: 1 }] }] }), opts(), NOW);
  assert.equal(r.ok, false); assert.match(r.errors[0], /status "constructor" is not mapped/);
  const pay = mapHistoricalOrder(sliceOf({ orders: [{ id: 1, created_at: '2022-01-01', status: 'done', payment_status: 'toString', items: [{ qty: 1, price: 1 }] }] }), opts(), NOW);
  assert.equal(pay.ok, false);
});
test('mapping: reconciliation passes for exact figures and for a fee', () => {
  const base = { id: 1, created_at: '2022-01-01', status: 'done', items: [{ qty: 2, price: 100 }], shipping: 50, fee: 10, discount: 20 };
  const ok = mapHistoricalOrder(sliceOf({ orders: [{ ...base, total: 240 }] }), opts(), NOW);
  assert.ok(ok.ok, JSON.stringify(ok.errors)); assert.equal(ok.order.platformFee, 10);
  const off = mapHistoricalOrder(sliceOf({ orders: [{ ...base, total: 241 }] }), opts(), NOW);
  assert.equal(off.ok, false); assert.match(off.errors[0], /Total \(241\.00\) does not equal subtotal - discount \+ shipping \+ fee \(240\.00\)/);
});
test('mapping: numeric legacy status codes need statusMap; fields overrides rename columns; productMap re-codes SKUs', () => {
  const order = { ord: 77, ordered_on: '2022-03-03 10:00:00', st: '3', items: [{ code: 'OLD-1', n: 1, amt: 10 }], t: 10 };
  const fields = { orders: { id: 'ord', createdAt: 'ordered_on', status: 'st', total: 't' }, items: { sku: 'code', quantity: 'n', unitPrice: 'amt' } };
  const no = mapHistoricalOrder(sliceOf({ orders: [order] }, 0, opts({ fields })), opts({ fields }), NOW);
  assert.equal(no.ok, false); assert.match(no.errors[0], /status "3" is not mapped/);
  const o2 = opts({ fields, statusMap: { 3: 'SHIPPED' }, productMap: { 'old-1': 'NEW-1' } });
  const yes = mapHistoricalOrder(sliceOf({ orders: [order] }, 0, o2), o2, NOW);
  assert.ok(yes.ok, JSON.stringify(yes.errors));
  assert.equal(yes.order.status, 'SHIPPED'); assert.equal(yes.order.lines[0].skuCandidates[0], 'NEW-1'); assert.equal(yes.order.lines[0].legacySku, 'OLD-1');
});
test('mapping: payment status is derived from payment records when the order carries none; bare "failed" order status is not guessed', () => {
  const o = { id: 1, created_at: '2022-01-01', status: 'done', items: [{ qty: 1, price: 100 }], payments: [{ amount: 40, status: 'paid' }] };
  const r = mapHistoricalOrder(sliceOf({ orders: [o] }), opts(), NOW);
  assert.equal(r.order.paymentStatus, 'PARTIALLY_PAID'); assert.ok(r.order.warnings.some((w) => w.code === 'PAYMENT_STATUS_DERIVED'));
  const f = mapHistoricalOrder(sliceOf({ orders: [{ ...o, status: 'failed' }] }), opts(), NOW);
  assert.equal(f.ok, false);
  assert.equal(DEFAULT_STATUS_MAP.failed, undefined);
});
test('mapping: unusable payment rows are dropped with a warning unless recordPayments is on, then they are errors', () => {
  const o = { id: 1, created_at: '2022-01-01', status: 'done', payment_status: 'paid', items: [{ qty: 1, price: 100 }], payments: [{ amount: 'abc', status: 'paid' }] };
  assert.ok(mapHistoricalOrder(sliceOf({ orders: [o] }), opts(), NOW).ok);
  const strict = opts({ recordPayments: true });
  const r = mapHistoricalOrder(sliceOf({ orders: [o] }, 0, strict), strict, NOW);
  assert.equal(r.ok, false); assert.match(r.errors[0], /Payment 1: amount is missing or not valid/);
});
test('mapping: only http(s) tracking links are kept; invalid e-mail is dropped with a warning', () => {
  const o = { id: 1, created_at: '2022-01-01', status: 'done', email: 'not-an-email', items: [{ qty: 1, price: 1 }], shipments: [{ tracking_number: 'T1', tracking_url: 'javascript:alert(1)' }] };
  const r = mapHistoricalOrder(sliceOf({ orders: [o] }), opts(), NOW);
  assert.equal(r.order.shipping.trackingUrl, null); assert.equal(r.order.customer.email, null);
  const codes = r.order.warnings.map((w) => w.code);
  assert.ok(codes.includes('TRACKING_URL_DROPPED') && codes.includes('EMAIL_INVALID'));
});

// ------------------------------------------------------------------------------------------------ writer (in-memory db)
const ci = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
function makeDb({ orders = [], variations = [], products = [], users = [], rowStatus = 'VALID' } = {}) {
  const st = { orders: orders.map((o) => ({ ...o })), row: { id: 'row1', status: rowStatus, attempts: 0 }, events: [], touched: new Set(), placeholderCalls: 0 };
  const model = (name, impl) => new Proxy(impl, { get: (t, k) => { if (k in t) { st.touched.add(`${name}.${String(k)}`); return t[k]; } throw new Error(`FORBIDDEN access: ${name}.${String(k)}`); } });
  const eq = (where) => (r) => where.OR.some((c) => (c.sku ? ci(r.sku, c.sku.equals) : false));
  const base = {
    orderImportRow: model('orderImportRow', {
      updateMany: async ({ where, data }) => { if (!where.status.in.includes(st.row.status)) return { count: 0 }; if (data.attempts) st.row.attempts++; return { count: 1 }; },
      update: async ({ data }) => { Object.assign(st.row, data); return st.row; },
    }),
    order: model('order', {
      findFirst: async ({ where }) => st.orders.find((o) => where.OR.some((c) => (c.externalOrderId !== undefined ? o.importSource === c.importSource && o.externalOrderId === c.externalOrderId : ci(o.orderNumber, c.orderNumber.equals)))) ?? null,
      create: async ({ data }) => { const rec = { id: `o${st.orders.length + 1}`, ...data }; st.orders.push(rec); return { id: rec.id }; },
      findMany: async ({ where }) => st.orders.filter((o) => where.OR.some((c) => (c.externalOrderId ? o.importSource === c.importSource && c.externalOrderId.in.includes(o.externalOrderId) : c.orderNumber.in.some((n) => ci(n, o.orderNumber))))),
    }),
    productVariation: model('productVariation', { findMany: async ({ where }) => variations.filter(eq(where)) }),
    product: model('product', { findMany: async ({ where }) => products.filter(eq(where)) }),
    user: model('user', { findMany: async ({ where, take }) => users.filter((u) => ci(u.email, where.email.equals) && u.role === where.role && u.isActive === where.isActive).slice(0, take) }),
  };
  const db = new Proxy(base, { get: (t, k) => { if (k in t) return t[k]; throw new Error(`FORBIDDEN model access: ${String(k)}`); } });
  return { db, st };
}
const deps = (st, extra = {}) => ({
  recordEvent: async (_db, input) => { st.events.push(input); },
  dbNull: Symbol('DbNull'),
  getPlaceholderProductId: async () => { st.placeholderCalls++; return 'PLACEHOLDER'; },
  ...extra,
});
const args = (order, extra = {}) => ({ batch: { id: 'b1', source: 'legacy-oldshop' }, row: { id: 'row1', rowNumber: 1 }, order, actorId: 'admin1', allowFailed: false, now: NOW, ...extra });
const orderOf = (i, extra) => { const r = mapSample(i, extra); assert.ok(r.ok, JSON.stringify(r.errors)); return r.order; };

test('writer: creates the order with its ORIGINAL dates, legacy figures and references; matched items link to Bikubuy products', async () => {
  const { db, st } = makeDb({
    variations: [{ id: 'var1', sku: 'tshirt-blk-m', productId: 'p1' }],
    products: [{ id: 'p2', sku: 'CAP-01' }],
    users: [{ id: 'u1', email: 'RAHIM@example.com', role: 'CUSTOMER', isActive: true }],
  });
  const order = orderOf(0);
  const d = deps(st);
  const res = await writeHistoricalOrder(db, d, args(order));
  assert.equal(res.created, true);
  const o = st.orders[0];
  assert.equal(o.orderNumber, 'LEG-1001'); assert.equal(o.orderNumberSource, 'EXTERNAL'); assert.equal(o.externalOrderNumber, '1001');
  assert.equal(o.createdAt.toISOString(), '2023-04-18T08:30:00.000Z'); assert.equal(o.updatedAt.toISOString(), '2023-04-18T08:30:00.000Z');
  assert.equal(o.status, 'COMPLETED'); assert.equal(o.paymentStatus, 'PAID');
  assert.equal(o.importSource, 'bikubuy-historical-import'); assert.equal(o.externalOrderId, 'oldshop:1001'); assert.equal(o.creationChannel, 'CSV_IMPORT');
  assert.equal(o.externalStatus, 'Complete'); assert.equal(o.importedAt, NOW);
  assert.deepEqual([o.subtotal, o.discountAmount, o.deliveryCharge, o.total], [2500, 200, 100, 2400]);
  assert.equal(o.customerId, 'u1', 'linked by exact e-mail, case-insensitively');
  assert.equal(o.courierName, 'Pathao'); assert.equal(o.courierConsignmentId, 'CN-77'); assert.equal(o.courierSyncedAt, undefined, 'no courier sync is faked');
  assert.equal(o.storeId, undefined, 'no shop sequence is touched');
  const [i1, i2] = o.items.create;
  assert.deepEqual([i1.productId, i1.productVariationId, i1.productNameSnapshot, i1.skuSnapshot], ['p1', 'var1', 'T-Shirt', 'TSHIRT-BLK-M']);
  assert.deepEqual([i2.productId, i2.productVariationId], ['p2', null], 'product-level SKU match');
  assert.equal(o.payments, undefined, 'no Payment rows unless recordPayments is on');
  assert.equal(st.row.status, 'IMPORTED'); assert.equal(st.row.orderId, 'o1'); assert.equal(st.row.errors, d.dbNull, 'row errors cleared with Prisma.DbNull');
  assert.equal(st.placeholderCalls, 0);
  assert.equal(st.events.length, 1);
  const ev = st.events[0];
  assert.equal(ev.type, 'IMPORTED'); assert.equal(ev.actorType, 'IMPORT'); assert.equal(ev.dedupeKey, 'hist-import:row1:created');
  assert.equal(ev.metadata.kind, 'HISTORICAL'); assert.equal(ev.metadata.stock, 'NEUTRAL_IMPORTED'); assert.equal(ev.metadata.paymentLedger, 'NOT_RECORDED');
  assert.equal(ev.metadata.legacyStatus, 'Complete'); assert.equal(ev.metadata.originalDate, '2023-04-18T08:30:00.000Z');
});
test('writer: SAFETY — only order, order item, payment-less data, row, event and read-only lookups are touched (inventory, stock, coupon, email, cart models throw)', async () => {
  const { db, st } = makeDb();
  await writeHistoricalOrder(db, deps(st), args(orderOf(0)));
  await writeHistoricalOrder(db, deps(st), { ...args(orderOf(1)), row: { id: 'row1', rowNumber: 2 } }).catch(() => {});
  const allowed = new Set(['orderImportRow.updateMany', 'orderImportRow.update', 'order.findFirst', 'order.create', 'productVariation.findMany', 'product.findMany', 'user.findMany']);
  for (const t of st.touched) assert.ok(allowed.has(t), `unexpected access: ${t}`);
  for (const forbidden of ['inventory', 'stockLedger', 'coupon', 'cart', 'abandonedCartRecovery', 'incompleteCheckout', 'notification', 'payment', 'subscriber']) {
    assert.throws(() => db[forbidden], /FORBIDDEN/);
  }
  assert.throws(() => db.order.update, /FORBIDDEN/, 'an existing order can never be updated');
  assert.throws(() => db.order.delete, /FORBIDDEN/);
  assert.throws(() => db.order.upsert, /FORBIDDEN/);
  assert.throws(() => db.product.update, /FORBIDDEN/);
});
test('writer: an existing order is never overwritten — same legacy reference or same number -> DUPLICATE, nothing created', async () => {
  const existing = { id: 'old', orderNumber: 'LEG-1001', importSource: 'bikubuy-historical-import', externalOrderId: 'oldshop:1001', total: 1 };
  const a = makeDb({ orders: [existing] });
  await assert.rejects(() => writeHistoricalOrder(a.db, deps(a.st), args(orderOf(0))), (e) => e instanceof HistoricalDuplicateError && /Already imported from "legacy-oldshop" as order LEG-1001/.test(e.message));
  assert.equal(a.st.orders.length, 1); assert.equal(a.st.orders[0].total, 1, 'untouched'); assert.equal(a.st.events.length, 0);
  // an order written by the FIRST 08A build (legacy-<key> + bare legacy id) is also a duplicate, and is never touched
  const c = makeDb({ orders: [{ id: 'o1', orderNumber: 'LEG-OLD', importSource: 'legacy-oldshop', externalOrderId: '1001', total: 7 }] });
  await assert.rejects(() => writeHistoricalOrder(c.db, deps(c.st), args(orderOf(0))), (e) => e instanceof HistoricalDuplicateError && /Already imported/.test(e.message));
  assert.equal(c.st.orders.length, 1); assert.equal(c.st.orders[0].total, 7);
  const b = makeDb({ orders: [{ id: 'x', orderNumber: 'leg-1001', importSource: null, externalOrderId: null }] });
  await assert.rejects(() => writeHistoricalOrder(b.db, deps(b.st), args(orderOf(0))), (e) => e instanceof HistoricalDuplicateError && /already used by another order/.test(e.message));
  assert.equal(b.st.orders.length, 1);
});
test('writer: idempotent — replaying an imported row (retry, double click, concurrent worker) creates nothing', async () => {
  const { db, st } = makeDb();
  const order = orderOf(0);
  assert.equal((await writeHistoricalOrder(db, deps(st), args(order))).created, true);
  const again = await writeHistoricalOrder(db, deps(st), args(order, { allowFailed: true }));
  assert.equal(again.created, false);
  assert.equal(st.orders.length, 1); assert.equal(st.events.length, 1);
});
test('writer: confirm takes only VALID rows, retry may also take FAILED ones', async () => {
  const failed = makeDb({ rowStatus: 'FAILED' });
  assert.equal((await writeHistoricalOrder(failed.db, deps(failed.st), args(orderOf(0), { allowFailed: false }))).created, false);
  assert.equal(failed.st.orders.length, 0);
  assert.equal((await writeHistoricalOrder(failed.db, deps(failed.st), args(orderOf(0), { allowFailed: true }))).created, true);
});
test('writer: a deleted product keeps the order — the line stays on the hidden placeholder with its legacy name, SKU and price', async () => {
  const { db, st } = makeDb();
  const res = await writeHistoricalOrder(db, deps(st), args(orderOf(1)));
  assert.equal(res.created, true);
  const item = st.orders[0].items.create[0];
  assert.deepEqual([item.productId, item.productVariationId, item.productNameSnapshot, item.unitPrice, item.quantity, item.lineTotal], ['PLACEHOLDER', null, 'Discontinued mug', 200, 4, 800]);
  assert.equal(st.placeholderCalls, 1);
  assert.ok(res.warnings.some((w) => w.code === 'PRODUCT_NOT_FOUND'));
  assert.equal(st.orders[0].customerId, null, 'unlinked customer');
});
test('writer: unmatchedProducts REJECT fails the row with a PII-free message and writes nothing', async () => {
  const { db, st } = makeDb();
  await assert.rejects(() => writeHistoricalOrder(db, deps(st), args(orderOf(1, { unmatchedProducts: 'REJECT' }))), (e) => e instanceof HistoricalRowError && /unmatchedProducts is REJECT/.test(e.message));
  assert.equal(st.orders.length, 0);
});
test('writer: an ambiguous SKU is never guessed', async () => {
  const { db, st } = makeDb({ variations: [{ id: 'a', sku: 'CAP-01', productId: 'p1' }, { id: 'b', sku: 'cap-01', productId: 'p2' }] });
  const res = await writeHistoricalOrder(db, deps(st), args(orderOf(0)));
  assert.ok(res.warnings.some((w) => w.code === 'PRODUCT_AMBIGUOUS'));
  const cap = st.orders[0].items.create[1];
  assert.deepEqual([cap.productId, cap.productVariationId], ['PLACEHOLDER', null]);
});
test('writer: customer linking is exact-e-mail only, one active customer account, and can be switched off', async () => {
  const users = [{ id: 'u1', email: 'rahim@example.com', role: 'CUSTOMER', isActive: true }, { id: 'u2', email: 'Rahim@Example.com', role: 'CUSTOMER', isActive: true }];
  const dup = makeDb({ users });
  await writeHistoricalOrder(dup.db, deps(dup.st), args(orderOf(0)));
  assert.equal(dup.st.orders[0].customerId, null, 'two accounts match: nothing is guessed');
  const staff = makeDb({ users: [{ id: 's', email: 'rahim@example.com', role: 'STAFF', isActive: true }] });
  await writeHistoricalOrder(staff.db, deps(staff.st), args(orderOf(0)));
  assert.equal(staff.st.orders[0].customerId, null, 'staff accounts are never linked');
  const none = makeDb({ users: [users[0]] });
  await writeHistoricalOrder(none.db, deps(none.st), args(orderOf(0, { linkCustomers: 'NONE' })));
  assert.equal(none.st.orders[0].customerId, null);
});
test('writer: payment ledger rows are written only when recordPayments is on, with replay-safe keys and no gateway data', async () => {
  const { db, st } = makeDb();
  await writeHistoricalOrder(db, deps(st), args(orderOf(0, { recordPayments: true })));
  const p = st.orders[0].payments.create;
  assert.equal(p.length, 1);
  assert.deepEqual([p[0].gateway, p[0].amount, p[0].status, p[0].source, p[0].recordedById], ['bKash', 2400, 'PAID', 'HISTORICAL_IMPORT', 'admin1']);
  assert.equal(p[0].createdAt.toISOString(), '2023-04-18T08:35:00.000Z', 'the original payment date');
  assert.match(p[0].idempotencyKey, /^hist:[0-9a-f]{40}:0$/); assert.equal(p[0].txnId, undefined, 'no globally-unique txn id is invented');
  assert.equal(p[0].rawResponse.historicalImport, true);
  assert.equal(st.events[0].metadata.paymentLedger, 'RECORDED');
});
test('writer: assertWritable refuses a tampered or incomplete stored row', async () => {
  const good = orderOf(0);
  assert.doesNotThrow(() => assertWritable(good));
  for (const bad of [null, {}, { ...good, status: 'DONE' }, { ...good, importSource: 'shop' }, { ...good, total: -1 }, { ...good, lines: [] }, { ...good, createdAt: 'x' }, { ...good, lines: [{ ...good.lines[0], quantity: 0 }] }]) {
    assert.throws(() => assertWritable(bad), HistoricalRowError);
  }
  const { db, st } = makeDb();
  await assert.rejects(() => writeHistoricalOrder(db, deps(st), args({ ...good, status: 'DONE' })), HistoricalRowError);
  assert.equal(st.orders.length, 0);
});
test('preview duplicate lookup finds legacy references and taken order numbers in bulk', async () => {
  const { db } = makeDb({ orders: [{ id: '1', orderNumber: 'LEG-1', importSource: 'bikubuy-historical-import', externalOrderId: 'oldshop:1' }, { id: '2', orderNumber: 'BK-9', importSource: null, externalOrderId: null }] });
  const r = await findExistingHistorical(db, 'oldshop', [{ legacyOrderId: '1', orderNumber: 'LEG-1' }, { legacyOrderId: '2', orderNumber: 'bk-9' }, { legacyOrderId: '3', orderNumber: 'LEG-3' }]);
  assert.equal(r.byLegacyId.get('1'), 'LEG-1'); assert.equal(r.byLegacyId.has('2'), false);
  assert.ok(r.numbersTaken.has('bk-9') && !r.numbersTaken.has('leg-3'));
});

// ------------------------------------------------------------------------------------------------ 08A corrections: resource limits
test('limits: conservative defaults, configurable by environment, clamped to a hard ceiling, junk ignored', () => {
  const d = historicalLimits({});
  assert.deepEqual([d.maxBytes, d.maxOrders, d.maxLinesPerOrder, d.maxRecords, d.maxConcurrentPreviews], [10 * 1024 * 1024, 5000, 200, 60000, 2]);
  const c = historicalLimits({ HISTORICAL_IMPORT_MAX_ORDERS: '100', HISTORICAL_IMPORT_MAX_BYTES: '999999999999', HISTORICAL_IMPORT_MAX_LINES_PER_ORDER: 'abc', HISTORICAL_IMPORT_MAX_RECORDS: '-5', HISTORICAL_IMPORT_MAX_CONCURRENT_PREVIEWS: '1.5' });
  assert.equal(c.maxOrders, 100); assert.equal(c.maxBytes, 100 * 1024 * 1024, 'clamped to the ceiling');
  assert.equal(c.maxLinesPerOrder, 200); assert.equal(c.maxRecords, 60000); assert.equal(c.maxConcurrentPreviews, 2);
  assert.equal(historicalLimits({ HISTORICAL_IMPORT_MAX_ORDERS: '0' }).maxOrders, 5000);
});
test('limits: oversized uploads fail with a clear message BEFORE any mapping', () => {
  const lim = { ...historicalLimits({}), maxBytes: 2048, maxOrders: 3, maxRecords: 6 };
  const fail = (b, re) => assert.throws(() => parseHistoricalDataset(b, opts(), lim), (e) => e instanceof HistoricalDatasetError && re.test(e.message), re.toString());
  fail(Buffer.alloc(3000, 32), /larger than .* MB/);
  fail(buf({ orders: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }] }), /more than 3 orders/);
  fail(buf({ orders: [{ id: 1 }, { id: 2 }, { id: 3 }], orderItems: [1, 2, 3, 4].map((i) => ({ order_id: 1, sku: String(i) })) }), /7 records across all tables; the limit is 6/);
  const nd = Array.from({ length: 50 }, (_, i) => JSON.stringify({ id: i })).join('\n');
  fail(Buffer.from(nd), /more than 3 orders/);
});
test('limits: an oversized order record, too many lines or too many payments is a row error, not a crash', () => {
  const lim = { ...historicalLimits({}), maxOrderBytes: 1024, maxLinesPerOrder: 2 };
  const m = (order) => mapHistoricalOrder(sliceOf({ orders: [order] }), opts(), NOW, lim);
  const base = { id: 1, created_at: '2022-01-01', status: 'done' };
  assert.match(m({ ...base, items: [{ qty: 1, price: 1 }], note: 'x'.repeat(2000) }).errors[0], /larger than 1 KB/);
  assert.match(m({ ...base, items: [1, 2, 3].map(() => ({ qty: 1, price: 1 })) }).errors.join(), /more than 2 item lines/);
  assert.match(m({ ...base, items: [{ qty: 1, price: 1 }], payments: Array.from({ length: 51 }, () => ({})) }).errors[0], /more than 50 payment records/);
});

// ------------------------------------------------------------------------------------------------ 08A corrections: payment ledger is explicit and never invented
const payOrder = (payments, extra = {}) => ({ id: 1, created_at: '2022-01-01 10:00:00', status: 'done', payment_status: 'paid', total: 100, items: [{ qty: 1, price: 100 }], payments, ...extra });
const mapPay = (order, o = {}) => { const op = opts(o); return mapHistoricalOrder(sliceOf({ orders: [order] }, 0, op), op, NOW); };
test('payments: default OFF — payment data is read but the ledger is DISABLED', () => {
  const r = mapPay(payOrder([{ amount: 100, status: 'paid', method: 'bkash', paid_at: '2022-01-01 10:05:00' }]));
  assert.ok(r.ok); assert.equal(r.order.paymentLedger, 'DISABLED'); assert.equal(r.order.policy.recordPayments, false);
});
test('payments: with recordPayments only COMPLETE explicit data is accepted; nothing is invented', () => {
  const on = { recordPayments: true };
  const good = mapPay(payOrder([{ amount: 100, status: 'paid', method: 'bkash', paid_at: '2022-01-01 10:05:00' }]), on);
  assert.ok(good.ok, JSON.stringify(good.errors)); assert.equal(good.order.paymentLedger, 'WILL_RECORD'); assert.equal(good.order.payments[0].paidAt, '2022-01-01T04:05:00.000Z');
  const err = (p, o = {}, re) => { const r = mapPay(payOrder([p], o), on); assert.equal(r.ok, false, JSON.stringify(p)); assert.match(r.errors.join(' | '), re); };
  err({ status: 'paid', method: 'bkash', paid_at: '2022-01-01 10:05:00' }, {}, /Payment 1: amount is missing or not valid/);
  err({ amount: 100, method: 'bkash', paid_at: '2022-01-01 10:05:00' }, {}, /status is missing/);
  err({ amount: 100, status: 'paid', method: 'bkash' }, {}, /payment date is missing/);
  err({ amount: 100, status: 'paid', method: 'bkash', paid_at: 'soon' }, {}, /payment date is not a valid date/);
  err({ amount: 100, status: 'paid', paid_at: '2022-01-01 10:05:00' }, {}, /payment method is missing/);
  err({ amount: 100, status: 'pending', method: 'bkash', paid_at: '2022-01-01 10:05:00' }, {}, /cannot be recorded as a ledger entry/);
  err({ amount: 100, status: 'paid', method: 'bkash', paid_at: '2999-01-01 00:00:00' }, {}, /not a valid date/);
  // the order's own method is REAL data and may stand in for a missing per-payment method; a missing one may not
  const viaOrder = mapPay(payOrder([{ amount: 100, status: 'paid', paid_at: '2022-01-01 10:05:00' }], { payment_method: 'COD' }), on);
  assert.ok(viaOrder.ok); assert.equal(viaOrder.order.payments[0].method, 'COD');
});
test('payments: option on but no payment data in the upload -> NO_PAYMENT_DATA, no ledger rows, no error', () => {
  const r = mapPay(payOrder([]), { recordPayments: true });
  assert.ok(r.ok); assert.equal(r.order.paymentLedger, 'NO_PAYMENT_DATA'); assert.deepEqual(r.order.payments, []);
});
test('payments: option off + broken payment rows never become ledger entries (dropped with a warning)', async () => {
  const r = mapPay(payOrder([{ amount: 'x', status: 'paid' }]));
  assert.ok(r.ok); assert.deepEqual(r.order.payments, []);
  const { db, st } = makeDb();
  await writeHistoricalOrder(db, deps(st), args(r.order));
  assert.equal(st.orders[0].payments, undefined);
});
test('writer: refuses a stored ledger record that lacks a date / method / recordable status, and never substitutes the order date', async () => {
  const good = mapPay(payOrder([{ amount: 100, status: 'paid', method: 'bkash', paid_at: '2022-01-01 10:05:00' }]), { recordPayments: true }).order;
  for (const patch of [{ paidAt: null }, { method: null }, { status: 'UNPAID' }, { amount: -1 }]) {
    const bad = { ...good, payments: [{ ...good.payments[0], ...patch }] };
    const { db, st } = makeDb();
    await assert.rejects(() => writeHistoricalOrder(db, deps(st), args(bad)), HistoricalRowError, JSON.stringify(patch));
    assert.equal(st.orders.length, 0);
  }
  const { db, st } = makeDb();
  await writeHistoricalOrder(db, deps(st), args(good));
  assert.equal(st.orders[0].payments.create[0].createdAt.toISOString(), '2022-01-01T04:05:00.000Z');
});

// ------------------------------------------------------------------------------------------------ 08A corrections: placeholder + historical-order protection (pure parts)
import { readFileSync } from 'node:fs';
import { HISTORICAL_PLACEHOLDER_SLUG, EXCLUDE_HISTORICAL_PLACEHOLDER, isHistoricalPlaceholderSlug } from '../../products/historical-placeholder.util.ts';
import { isHistoricalOrder, historicalOrderReadOnlyMessage } from '../order-historical.util.ts';
test('placeholder: one fixed slug, excluded by the shared where-fragment', () => {
  assert.equal(isHistoricalPlaceholderSlug(HISTORICAL_PLACEHOLDER_SLUG), true);
  assert.equal(isHistoricalPlaceholderSlug('t-shirt'), false);
  assert.deepEqual(EXCLUDE_HISTORICAL_PLACEHOLDER, { slug: { not: HISTORICAL_PLACEHOLDER_SLUG } });
});
test('historical orders are recognised by importSource only; website and ordinary third-party orders are not', () => {
  assert.equal(isHistoricalOrder({ importSource: HISTORICAL_IMPORT_SOURCE }), true);
  assert.equal(HISTORICAL_IMPORT_SOURCE, 'bikubuy-historical-import');
  for (const o of [null, undefined, {}, { importSource: null }, { importSource: 'Daraz' }, { importSource: 'Legacy' }, { importSource: 'old-legacy-x' }, { importSource: 'legacy-oldshop' }, { importSource: 'legacy-' }, { importSource: 'BIKUBUY-HISTORICAL-IMPORT' }, { importSource: 'bikubuy-historical-import-2' }]) assert.equal(isHistoricalOrder(o), false, 'exact equality only: ' + JSON.stringify(o));
  assert.match(historicalOrderReadOnlyMessage('LEG-1'), /LEG-1 is a historical imported order and is read-only/);
  assert.match(historicalOrderReadOnlyMessage(null), /^This order is a historical/);
  assert.equal(isHistoricalOrder({ importSource: importSourceFor({ sourceKey: 'oldshop' }) }), true, 'import and guard share the one constant');
});

// WIRING: source-level checks that the guards stay in place (the services themselves need Nest / Prisma to load)
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
test('wiring: every historical import route requires auth + role + orders.import, and the service re-checks', () => {
  const c = src('./historical-import.controller.ts');
  assert.match(c, /@UseGuards\(JwtAuthGuard\)\s*\n@Controller\('orders\/historical-imports'\)/);
  const routes = [...c.matchAll(/((?:  @[^\n]+\n)+)  (\w+)\(/g)].filter((m) => /@(Get|Post)\(/.test(m[1]));
  assert.ok(routes.length >= 9, `found ${routes.length} routes`);
  for (const [, decorators, name] of routes) {
    assert.match(decorators, /@Roles\(/, `${name} @Roles`);
    assert.match(decorators, /@RequireAllPermissions\('orders\.import'\)/, `${name} @RequireAllPermissions`);
  }
  const s = src('./historical-import.service.ts');
  for (const m of ['defaults', 'sample', 'listBatches', 'getBatch', 'getRows', 'cancelPreview']) assert.match(s, new RegExp(`async ${m}\\([^)]*\\)[^{]*\\{\\s*await this\\.assertAllowed`), `${m} checks permission first`);
  assert.match(s, /async preview\([^)]*\)[^{]*\{\s*await this\.assertAllowed/); assert.match(s, /private async run\([^)]*\)[^{]*\{\s*await this\.assertAllowed/);
  assert.equal((s.match(/adapter: HISTORICAL_ADAPTER_KEY/g) ?? []).length >= 6, true, 'every batch lookup is scoped to historical batches');
});
test('wiring: the old importer cannot list, read, discard or run historical batches', () => {
  const s = src('../import/order-import.service.ts');
  assert.equal((s.match(/historical-legacy-v1/g) ?? []).length >= 5, true);
  assert.match(s, /batch: \{ adapter: \{ not: 'historical-legacy-v1' \} \}/);
});
test('wiring: historical orders are read-only in every mutator the CRUD, status, bulk and payment flows pass through', () => {
  const o = src('../orders.service.ts');
  assert.equal((o.match(/assertNotHistoricalOrder\(/g) ?? []).length, 7, 'update, updateItems, setFailedDeliveryStatus, overrideToProcessing, updateStatus, updatePaymentStatus, remove');
  assert.match(src('../crud/order-crud.service.ts'), /assertNotHistoricalOrder\(pre as any, this\.prisma as any\)/);
  assert.match(src('../crud/order-manage.service.ts'), /assertNotHistoricalOrder\(order, this\.prisma as any\)/);
  const p = src('../../payments/payment-ledger.tx.ts');
  assert.match(p, /importSource: true/); assert.match(p, /assertNotHistoricalOrder\(order as any, tx as any\)/);
});
test('wiring: the placeholder product is excluded from lists, pickers, exports and refused by detail / flag / bulk paths', () => {
  const ps = src('../../products/products.service.ts');
  assert.match(ps, /\[EXCLUDE_HISTORICAL_PLACEHOLDER\]/); assert.match(ps, /andConditions\.push\(EXCLUDE_HISTORICAL_PLACEHOLDER\)/);
  assert.equal((ps.match(/isHistoricalPlaceholderSlug\(/g) ?? []).length, 2);
  assert.match(ps, /\.\.\.EXCLUDE_HISTORICAL_PLACEHOLDER,\n\s*\},/);
  assert.equal((src('../../products/products-bulk.service.ts').match(/\.\.\.EXCLUDE_HISTORICAL_PLACEHOLDER \}/g) ?? []).length, 3);
  assert.equal((src('../../products/bulk-upload/product-export.service.ts').match(/EXCLUDE_HISTORICAL_PLACEHOLDER/g) ?? []).length, 3);
});

// ------------------------------------------------------------------------------------------------ 08A final: exact historical source
const rowDb = (links) => ({ orderImportRow: { calls: [], findFirst: async function (a) { this.calls.push(a); return links.some((l) => l.orderId === a.where.orderId && a.where.batch.adapter === l.adapter) ? { id: 'r' } : null; } } });
test('exact source: a normal third-party order whose importSource merely starts with legacy- stays editable (no link to a historical batch)', async () => {
  const db = rowDb([]);
  assert.equal(await resolveIsHistoricalOrder({ id: 'o1', importSource: 'legacy-shopify' }, db), false);
  assert.equal(db.orderImportRow.calls.length, 1, 'verified against the database, not guessed from the prefix');
  assert.equal(await resolveIsHistoricalOrder({ id: 'o1', importSource: 'legacy-shopify' }, null), false, 'no db -> never classified by prefix');
  // linked only to the ORDINARY third-party importer's batch -> still not historical
  assert.equal(await resolveIsHistoricalOrder({ id: 'o2', importSource: 'legacy-shopify' }, rowDb([{ orderId: 'o2', adapter: 'third-party-csv' }])), false);
});
test('exact source: the reserved source is read-only without any database look-up; unrelated sources never touch the database', async () => {
  const db = rowDb([]);
  assert.equal(await resolveIsHistoricalOrder({ id: 'h1', importSource: HISTORICAL_IMPORT_SOURCE }, db), true);
  for (const s of [null, undefined, 'Daraz', 'facebook', 'old-legacy']) assert.equal(await resolveIsHistoricalOrder({ id: 'x', importSource: s }, db), false);
  assert.equal(db.orderImportRow.calls.length, 0);
});
test('compatibility: an order written by the first 08A build (legacy-<key> + link to a historical batch) remains read-only', async () => {
  assert.equal(await resolveIsHistoricalOrder({ id: 'old1', importSource: 'legacy-oldshop' }, rowDb([{ orderId: 'old1', adapter: 'historical-legacy-v1' }])), true);
  assert.equal(await resolveIsHistoricalOrder({ id: 'other', importSource: 'legacy-oldshop' }, rowDb([{ orderId: 'old1', adapter: 'historical-legacy-v1' }])), false, 'only the linked order');
});
test('wiring: the old third-party importer excludes historical batches by exact adapter equality only, never by source prefix', () => {
  const s = src('../import/order-import.service.ts');
  assert.equal(/startsWith\(\s*['"]legacy-/.test(s) || /startsWith:\s*['"]legacy-/.test(s), false);
  assert.match(s, /adapter: \{ not: 'historical-legacy-v1' \}/);
  for (const f of ['../order-historical.guard.ts', './historical-import.mapper.ts']) assert.equal(/importSource\.startsWith\(/.test(src(f)), false, f);
  // the only prefix use is the compat CANDIDATE test, which never classifies by itself (resolveIsHistoricalOrder needs the DB link)
  assert.equal((src('../order-historical.util.ts').match(/importSource\.startsWith\(/g) ?? []).length, 1);
});
test('mapper: every mapped order carries the reserved source and a per-system external id <sourceKey>:<legacy id>', async () => {
  const o = orderOf(0);
  assert.equal(o.importSource, HISTORICAL_IMPORT_SOURCE);
  const { db, st } = makeDb({});
  await writeHistoricalOrder(db, deps(st), args(o));
  assert.equal(st.orders[0].importSource, HISTORICAL_IMPORT_SOURCE);
  assert.equal(st.orders[0].externalOrderId, `oldshop:${o.legacyOrderId}`);
  assert.equal(await resolveIsHistoricalOrder(st.orders[0], null), true);
  // an older stored preview (importSource legacy-<key>) is still written with the reserved source
  const m = makeDb({});
  await writeHistoricalOrder(m.db, deps(m.st), args({ ...o, importSource: 'legacy-oldshop' }));
  assert.equal(m.st.orders[0].importSource, HISTORICAL_IMPORT_SOURCE);
});
