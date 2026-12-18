// PHASE 09A — focused tests for the CSV archive engine. Pure Node: no database, no Nest, no network.
// Run: node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/csv-archive/csv-archive.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CSV_BOM, CSV_EOL, CsvParseError, decodeCell, encodeCell, encodeHeader, encodeRow, escapeFormula, newEncodeStats, parseCsv, unescapeFormula,
} from './csv-archive.format.ts';
import { ARCHIVE_TABLES, CHILD_TABLES, ORDERS, PAYMENTS, selectOf } from './csv-archive.tables.ts';
import { CsvArchiveError, generateArchive, planSelection, DEFAULT_ENGINE_CONFIG, buildManifest } from './csv-archive.engine.ts';
import { CsvArchiveStorage, StorageError, isValidCode } from './csv-archive.storage.ts';
import { ZipFileWriter, readZipEntryFromFile } from './csv-archive.zip.ts';
import { validateSelection, isRealDay } from './csv-archive.selection.ts';
import { BANGLA, buildDataset, makeFakeStore, uid } from './csv-archive.testkit.ts';
import { readZip } from '../order-offloading/offload.zip.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const tmp = () => mkdtempSync(join(tmpdir(), 'csvarch-'));
const STATUSES = ['PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY'];
const NOW = new Date('2026-12-04T10:00:00.000Z');

async function gen(ds, selection, o = {}) {
  const root = o.root ?? tmp();
  const storage = new CsvArchiveStorage(root);
  const store = o.store ?? makeFakeStore(ds);
  const result = await generateArchive({ store, storage, now: () => NOW, cfg: { ...DEFAULT_ENGINE_CONFIG, ...(o.cfg ?? {}) }, source: { environment: 'test', database: 'bikubuy_test' } }, { selection, actorId: 'admin-1', expectedOrders: o.expectedOrders });
  const zipPath = storage.pathOf(result.code);
  const entries = readZip(readFileSync(zipPath));
  return { root, storage, result, zipPath, entries };
}
const csvOf = (entries, name) => parseCsv(entries.get(name).toString('utf8'));
const range = (from, to) => ({ mode: 'FILTER', createdFrom: from, createdTo: to });
const ALL = range('2026-01-01', '2026-01-31');

// ------------------------------------------------------------------------------------------------ CSV formatting
test('format: header has BOM, CRLF endings, and quoting follows RFC 4180', () => {
  const cols = [{ name: 'a', type: 'text' }, { name: 'b', type: 'text' }];
  assert.equal(encodeHeader(cols), `${CSV_BOM}a,b${CSV_EOL}`);
  assert.equal(CSV_EOL, '\r\n');
  assert.equal(encodeRow(cols, { a: 'x,y', b: 'say "hi"' }), `"x,y","say ""hi"""\r\n`);
  assert.equal(encodeRow(cols, { a: 'line1\nline2', b: 'cr\rend' }), `"line1\nline2","cr\rend"\r\n`);
  assert.equal(encodeRow(cols, { a: 'plain', b: 'ok' }), 'plain,ok\r\n');
});

test('format: Bangla, emoji and mixed Unicode survive a write/parse round trip and are valid UTF-8', () => {
  const cols = [{ name: 'n', type: 'text' }];
  for (const v of [BANGLA, 'ঢাকা', '১২৩ ৳', 'আতর 🌸 ø é', 'a\u200db']) {
    const csv = CSV_BOM + 'n' + CSV_EOL + encodeRow(cols, { n: v });
    assert.equal(parseCsv(csv).rows[0][0], v);
    assert.equal(Buffer.from(csv, 'utf8').toString('utf8'), csv);
  }
});

test('format: NULL and the empty string are different cells and both round-trip', () => {
  const cols = [{ name: 'a', type: 'text' }, { name: 'b', type: 'text' }, { name: 'c', type: 'int' }];
  const line = encodeRow(cols, { a: null, b: '', c: undefined });
  assert.equal(line, `,"",${CSV_EOL}`);
  const { rows } = parseCsv(`a,b,c${CSV_EOL}${line}`);
  assert.deepEqual(rows[0], [null, '', null]);
  assert.deepEqual(cols.map((c, i) => decodeCell(rows[0][i], c.type)), [null, '', null]);
});

test('format: formula injection is neutralised for every trigger character and is reversible', () => {
  for (const v of ['=1+1', '+8801711111111', '-5', '@SUM(A1)', '\tcmd', '\rcmd', '=HYPERLINK("http://x","y")']) {
    const cell = encodeCell(v, 'text');
    const raw = parseCsv(`h${CSV_EOL}${cell}${CSV_EOL}`).rows[0][0];
    assert.ok(raw.startsWith("'"), `${JSON.stringify(v)} must be protected`);
    assert.equal(unescapeFormula(raw), v, 'reversible');
  }
  // values that merely start with an apostrophe stay untouched and still round-trip
  for (const v of ["'hello", "'", "''x", "'=a", "''=a", 'a=b', ' =x', '1+1']) {
    const raw = parseCsv(`h${CSV_EOL}${encodeCell(v, 'text')}${CSV_EOL}`).rows[0][0];
    assert.equal(unescapeFormula(raw), v, `round trip of ${JSON.stringify(v)}`);
  }
  assert.equal(escapeFormula('plain'), 'plain');
  const stats = newEncodeStats();
  encodeCell('=x', 'text', stats); encodeCell('ok', 'text', stats);
  assert.equal(stats.formulaEscapedCells, 1);
});

test('format: typed columns stay numeric (negative refunds are NOT escaped) while malformed values cannot smuggle a formula', () => {
  assert.equal(encodeCell('-50.00', { decimal: 2 }), '-50.00');
  assert.equal(encodeCell(-5, 'int'), '-5');
  assert.equal(encodeCell(-0.25, 'float'), '-0.25');
  assert.equal(encodeCell('=1+1', { decimal: 2 }), "'=1+1");
  assert.equal(encodeCell('@x', 'int'), "'@x");
  assert.equal(encodeCell('+cmd', 'float'), "'+cmd");
  assert.equal(encodeCell('=2', 'datetime'), "'=2");
  assert.equal(encodeCell('=2', 'bool'), "'=2");
});

test('format: money is exact decimal text with the column scale; dates are ISO UTC; json is canonical', () => {
  const dec = (v) => ({ toFixed: (n) => Number(v).toFixed(n) });
  assert.equal(encodeCell(dec('100'), { decimal: 2 }), '100.00');
  assert.equal(encodeCell(60, { decimal: 2 }), '60.00');
  assert.equal(encodeCell('0.1', { decimal: 3 }), '0.1');
  assert.equal(encodeCell(new Date('2026-03-04T05:06:07.089Z'), 'datetime'), '2026-03-04T05:06:07.089Z');
  assert.equal(encodeCell(true, 'bool'), 'true');
  const j = encodeCell({ b: 2, a: [1, { z: 1, y: 'সুন্দর' }] }, 'json');
  assert.equal(parseCsv(`h${CSV_EOL}${j}${CSV_EOL}`).rows[0][0], '{"a":[1,{"y":"সুন্দর","z":1}],"b":2}');
  assert.deepEqual(decodeCell('{"a":1}', 'json'), { a: 1 });
});

test('format: unpaired surrogates are counted (reported), never silent', () => {
  const stats = newEncodeStats();
  encodeCell('ok \ud800 bad', 'text', stats);
  encodeCell('fine 🌸', 'text', stats);
  assert.equal(stats.lossyUnicodeCells, 1);
});

test('reader: strict about malformed CSV', () => {
  assert.throws(() => parseCsv('a,b\r\n"x'), CsvParseError);
  assert.throws(() => parseCsv('a,b\r\nx,y,z\r\n'), CsvParseError);
  assert.throws(() => parseCsv('a,b\r\nx"y,z\r\n'), CsvParseError);
  assert.throws(() => parseCsv('a,b\r\n"x"y,z\r\n'), CsvParseError);
  assert.throws(() => parseCsv(''), CsvParseError);
  assert.deepEqual(parseCsv('\ufeffa,b\nx,y\n').rows, [['x', 'y']], 'BOM and LF endings are accepted');
  assert.deepEqual(parseCsv('a,b\r\nx,\r\n').rows, [['x', null]]);
});

// ------------------------------------------------------------------------------------------------ table definitions vs schema
function schemaModels() {
  const src = readFileSync(new URL('../../../prisma/schema.prisma', import.meta.url), 'utf8');
  const names = [...src.matchAll(/^model (\w+) \{/gm)].map((m) => m[1]);
  const out = new Map();
  for (const m of src.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const fields = [];
    for (const line of m[2].split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('//') || t.startsWith('@@')) continue;
      const mm = /^(\w+)\s+([\w]+)(\[\])?(\?)?/.exec(t);
      if (!mm) continue;
      if (names.includes(mm[2]) || mm[3]) continue; // relation or list
      fields.push(mm[1]);
    }
    out.set(m[1], fields);
  }
  return out;
}

test('tables: every scalar field of each exported model is a column or a documented omission (nothing can go missing silently)', () => {
  const models = schemaModels();
  for (const def of ARCHIVE_TABLES.filter((d) => !d.partial)) {
    const fields = models.get(def.model);
    assert.ok(fields, `${def.model} exists in the Prisma schema`);
    const have = new Set([...def.columns.map((c) => c.name), ...def.omitted.map((o) => o.column)]);
    assert.deepEqual(fields.filter((f) => !have.has(f)), [], `${def.model}: schema fields missing from the CSV`);
    assert.deepEqual([...have].filter((c) => !fields.includes(c)), [], `${def.model}: CSV columns that are not model fields`);
    assert.equal(new Set(def.columns.map((c) => c.name)).size, def.columns.length, `${def.model}: duplicate column`);
  }
  for (const def of ARCHIVE_TABLES.filter((d) => d.partial)) for (const c of def.columns) assert.ok(models.get(def.model).includes(c.name), `${def.model}.${c.name}`);
  assert.deepEqual(PAYMENTS.omitted.map((o) => o.column), ['rawResponse']);
  assert.equal(Object.keys(selectOf(PAYMENTS)).includes('rawResponse'), false, 'the gateway payload is never even read');
});

test('tables: foreign keys point at exported files that exist, and every child table is wired to an order column', () => {
  const entities = new Set(ARCHIVE_TABLES.map((d) => d.entity));
  for (const def of ARCHIVE_TABLES) for (const f of def.foreignKeys) {
    assert.ok(def.columns.some((c) => c.name === f.column), `${def.entity}.${f.column} is a column`);
    if (f.inArchive) assert.ok(entities.has(f.references.split('.')[0]), `${f.references} exists`);
  }
  for (const { def, orderColumn } of CHILD_TABLES) assert.ok(def.columns.some((c) => c.name === orderColumn));
  assert.equal(new Set(ARCHIVE_TABLES.map((d) => d.file)).size, ARCHIVE_TABLES.length);
});

// ------------------------------------------------------------------------------------------------ engine
test('archive: package structure, UTF-8/BOM CSVs, original ids and relationships preserved, and `unzip -t` passes', async () => {
  const ds = buildDataset(60);
  const { entries, zipPath } = await gen(ds, ALL);
  assert.deepEqual([...entries.keys()].sort(), ['README.txt', 'csv/invoice_deliveries.csv', 'csv/invoices.csv', 'csv/order_events.csv', 'csv/order_items.csv', 'csv/order_print_logs.csv', 'csv/orders.csv', 'csv/payments.csv', 'csv/ref_campaigns.csv', 'csv/ref_coupons.csv', 'csv/ref_delivery_zones.csv', 'csv/ref_inventory.csv', 'csv/ref_order_platforms.csv', 'csv/ref_product_variations.csv', 'csv/ref_products.csv', 'csv/ref_stores.csv', 'csv/stock_ledger.csv', 'manifest.json'].sort());
  for (const [n, b] of entries) if (n.endsWith('.csv')) { assert.equal(b[0], 0xef); assert.equal(b[1], 0xbb); assert.equal(b[2], 0xbf); assert.ok(b.toString('utf8').includes('\r\n')); }
  const orders = csvOf(entries, 'csv/orders.csv');
  const items = csvOf(entries, 'csv/order_items.csv');
  const payments = csvOf(entries, 'csv/payments.csv');
  const oid = orders.header.indexOf('id');
  const orderIds = new Set(orders.rows.map((r) => r[oid]));
  assert.deepEqual([...orderIds].sort(), ds.orders.map((o) => o.id).sort(), 'every original order id');
  // every child row points at an exported order; product / variation / platform links resolve inside the package
  const products = new Set(csvOf(entries, 'csv/ref_products.csv').rows.map((r) => r[0]));
  const variations = new Set(csvOf(entries, 'csv/ref_product_variations.csv').rows.map((r) => r[0]));
  const platforms = new Set(csvOf(entries, 'csv/ref_order_platforms.csv').rows.map((r) => r[0]));
  const ii = (h, n) => h.indexOf(n);
  for (const r of items.rows) {
    assert.ok(orderIds.has(r[ii(items.header, 'orderId')]));
    assert.ok(products.has(r[ii(items.header, 'productId')]));
    const v = r[ii(items.header, 'productVariationId')];
    if (v !== null) assert.ok(variations.has(v));
  }
  for (const r of payments.rows) assert.ok(orderIds.has(r[ii(payments.header, 'orderId')]));
  for (const r of orders.rows) assert.ok(platforms.has(r[ii(orders.header, 'platformId')]));
  // original ids of items are preserved exactly
  assert.deepEqual(items.rows.map((r) => r[0]).sort(), ds.order_items.map((i) => i.id).sort());
  // real unzip agrees
  const t = spawnSync('unzip', ['-tq', zipPath], { encoding: 'utf8' });
  assert.equal(t.status, 0, t.stdout + t.stderr);
});

test('archive: values are preserved — amounts, statuses, timestamps, Bangla text, refunds (negative) — and a full CSV round trip equals the source', async () => {
  const ds = buildDataset(40);
  const { entries } = await gen(ds, ALL);
  const { header, rows } = csvOf(entries, 'csv/orders.csv');
  const colOf = new Map(ORDERS.columns.map((c) => [c.name, c.type]));
  assert.deepEqual(header, ORDERS.columns.map((c) => c.name), 'deterministic column order');
  const byId = new Map(ds.orders.map((o) => [o.id, o]));
  for (const r of rows) {
    const src = byId.get(r[0]);
    const rec = Object.fromEntries(header.map((h, i) => [h, decodeCell(r[i], colOf.get(h))]));
    assert.equal(rec.orderNumber, src.orderNumber);
    assert.equal(rec.status, src.status);
    assert.equal(rec.customerName, src.customerName);
    assert.equal(rec.customerPhone, src.customerPhone);
    assert.equal(rec.shippingAddress, src.shippingAddress);
    assert.equal(rec.total, '160.00');
    assert.equal(rec.deliveryCharge, '60.00');
    assert.equal(rec.createdAt, src.createdAt.toISOString());
    assert.deepEqual(rec.shippingAddressSnapshot, { a: [1, { y: 'সুন্দর', z: 1 }], b: 2 });
    assert.equal(rec.deletedAt, null);
  }
  assert.ok(rows.some((r) => r[header.indexOf('customerName')] === BANGLA || decodeCell(r[header.indexOf('customerName')], 'text') === BANGLA));
  const pays = csvOf(entries, 'csv/payments.csv');
  const amounts = pays.rows.map((r) => r[pays.header.indexOf('amount')]);
  assert.ok(amounts.includes('-50.00'), 'refund amounts stay numeric and negative, not text');
  assert.ok(amounts.every((a) => /^-?\d+\.\d{2}$/.test(a)));
  // formula protection applied to dangerous text, undone by the documented rule
  const raw = pays.rows.map((r) => r[pays.header.indexOf('reason')]).filter((v) => v !== null);
  assert.ok(raw.length > 0 && raw.every((v) => v.startsWith("'=")));
  assert.ok(raw.every((v) => unescapeFormula(v) === '=cmd|calc'));
  // the empty-string event note is distinguished from a NULL note
  const ev = csvOf(entries, 'csv/order_events.csv');
  const notes = ev.rows.map((r) => r[ev.header.indexOf('note')]);
  assert.ok(notes.includes('') && notes.includes(null));
});

test('manifest: describes every file accurately (records, columns, bytes), without any checksum or verification claim', async () => {
  const ds = buildDataset(25);
  const { entries, result } = await gen(ds, ALL);
  const m = JSON.parse(entries.get('manifest.json').toString('utf8'));
  assert.deepEqual(m, JSON.parse(JSON.stringify(result.manifest)), 'the stored manifest is the returned manifest');
  assert.equal(m.archiveType, 'bikubuy-order-csv-archive');
  assert.equal(m.formatVersion, 1);
  assert.equal(m.createdAt, NOW.toISOString());
  assert.equal(m.archiveCode, result.code);
  assert.deepEqual(m.source, { environment: 'test', database: 'bikubuy_test' });
  assert.equal(m.files.length, ARCHIVE_TABLES.length);
  for (const f of m.files) {
    const csv = entries.get(f.name);
    assert.ok(csv, `${f.name} is in the package`);
    assert.equal(f.bytes, csv.length, `${f.name} byte count`);
    const parsed = parseCsv(csv.toString('utf8'));
    assert.equal(f.records, parsed.rows.length, `${f.name} record count`);
    assert.deepEqual(f.columns, parsed.header, `${f.name} columns`);
    assert.equal(m.totals[f.entity], f.records);
  }
  assert.equal(m.totals.orders, 25);
  assert.equal(m.totals.order_items, 50);
  assert.equal(m.totals.payments, 25 + 2); // two refund rows (every 10th order)
  assert.deepEqual(m.selection, { mode: 'FILTER', createdFrom: '2026-01-01', createdTo: '2026-01-31', status: null, dateBasis: m.selection.dateBasis, alwaysExcluded: m.selection.alwaysExcluded });
  assert.equal(m.exportedOrderDateRange.from, '2026-01-01T00:00:00.000Z');
  // 09CA: checksums of the constituent files are generated; NOTHING is claimed as verified
  assert.equal(m.integrity.verified, false);
  assert.equal(m.integrity.checksums, true);
  assert.equal(m.integrity.checksum.status, 'GENERATED'); assert.equal(m.integrity.verification.status, 'NOT_VERIFIED');
  const text = JSON.stringify(m);
  assert.equal(/"verified":\s*true|"status":\s*"VERIFIED"/.test(text), false, 'no verified claim');
  assert.ok(m.exclusions.some((e) => e.code === 'COLUMN_OMITTED' && /rawResponse/.test(e.message)));
  assert.ok(m.exclusions.some((e) => e.code === 'REFERENCE_NOT_EXPORTED' && /^users /.test(e.message)));
  assert.equal(m.exclusions.some((e) => e.code === 'RELATED_TABLES_NOT_EXPORTED'), false, 'the old blanket statement is gone: stores, coupons, zones and campaigns ARE exported when referenced');
  assert.ok(!/postgres(ql)?:\/\//i.test(text) && !/password|secret/i.test(text), 'no connection string or secret');
  assert.match(entries.get('README.txt').toString('utf8'), /NOT been verified/);
});

test('archive: output is deterministic — the same selection gives byte-identical CSV files', async () => {
  const ds = buildDataset(30);
  const a = await gen(ds, ALL);
  const b = await gen(ds, ALL);
  for (const [n, buf] of a.entries) if (n.endsWith('.csv')) assert.ok(buf.equals(b.entries.get(n)), n);
  assert.notEqual(a.result.code, b.result.code, 'but every archive gets its own name');
});

test('selection: a date range and a status filter export exactly the matching orders and their related rows only', async () => {
  const ds = buildDataset(100);
  // minute i from 2026-01-01T00:00; all in Jan 1 -> use ids to pick; restrict by status
  const { entries } = await gen(ds, { mode: 'FILTER', createdFrom: '2026-01-01', status: 'CANCELLED' });
  const orders = csvOf(entries, 'csv/orders.csv');
  const expected = ds.orders.filter((o) => o.status === 'CANCELLED').map((o) => o.id).sort();
  assert.deepEqual(orders.rows.map((r) => r[0]).sort(), expected);
  const items = csvOf(entries, 'csv/order_items.csv');
  assert.ok(items.rows.every((r) => expected.includes(r[1])), 'only items of selected orders');
  assert.equal(items.rows.length, expected.length * 2);
  // unrelated catalogue rows are not exported: only referenced products
  const refs = csvOf(entries, 'csv/ref_products.csv').rows.map((r) => r[0]);
  const used = new Set(items.rows.map((r) => r[2]));
  assert.deepEqual(refs.sort(), [...used].sort());
});

test('selection: a date range cuts at UTC day boundaries, both ends inclusive', async () => {
  const ds = buildDataset(5);
  ds.orders[0].createdAt = new Date('2025-12-31T23:59:59.999Z');
  ds.orders[1].createdAt = new Date('2026-01-01T00:00:00.000Z');
  ds.orders[2].createdAt = new Date('2026-01-01T23:59:59.999Z');
  ds.orders[3].createdAt = new Date('2026-01-02T00:00:00.000Z');
  ds.orders[4].createdAt = new Date('2026-01-03T00:00:00.000Z');
  const { entries } = await gen(ds, range('2026-01-01', '2026-01-02'));
  assert.deepEqual(csvOf(entries, 'csv/orders.csv').rows.map((r) => r[0]).sort(), [ds.orders[1].id, ds.orders[2].id, ds.orders[3].id].sort());
  const open = await gen(ds, { mode: 'FILTER', createdTo: '2026-01-01' });
  assert.equal(csvOf(open.entries, 'csv/orders.csv').rows.length, 3, 'end-only range: everything up to and including that day');
});

test('selection: selected orders export exactly those, with their related rows', async () => {
  const ds = buildDataset(30);
  const pick = [ds.orders[3].id, ds.orders[17].id, ds.orders[29].id];
  const { entries, result } = await gen(ds, { mode: 'SELECTED', orderIds: pick });
  assert.deepEqual(csvOf(entries, 'csv/orders.csv').rows.map((r) => r[0]).sort(), [...pick].sort());
  assert.equal(csvOf(entries, 'csv/order_items.csv').rows.length, 6);
  assert.equal(result.manifest.selection.selectedOrders, 3);
  assert.deepEqual(result.manifest.selection.orderIds, [...pick].sort());
  // stock ledger rows reference the order through refOrderId
  const sl = csvOf(entries, 'csv/stock_ledger.csv');
  assert.deepEqual(sl.rows.map((r) => r[sl.header.indexOf('refOrderId')]).sort(), [...pick].sort());
});

test('consistency: selected orders that are missing, deleted or offloaded are REPORTED, not silently dropped; nothing is written', async () => {
  const ds = buildDataset(10);
  ds.orders[1].offloadedAt = new Date('2026-02-01T00:00:00Z');
  ds.orders[2].deletedAt = new Date('2026-02-01T00:00:00Z');
  const ghost = uid(9999);
  const sel = { mode: 'SELECTED', orderIds: [ds.orders[0].id, ds.orders[1].id, ds.orders[2].id, ghost] };
  const plan = await makeFakeStore(ds).withSnapshot((r) => planSelection(r, sel));
  assert.deepEqual(plan.blockers.map((b) => b.code).sort(), ['SELECTED_ORDER_DELETED', 'SELECTED_ORDER_NOT_FOUND', 'SELECTED_ORDER_OFFLOADED']);
  assert.deepEqual(plan.blockers.find((b) => b.code === 'SELECTED_ORDER_NOT_FOUND').sample, [ghost]);
  const root = tmp();
  await assert.rejects(gen(ds, sel, { root }), (e) => e instanceof CsvArchiveError && e.kind === 'INCONSISTENT' && e.issues.length === 3);
  assert.deepEqual(readdirSync(root).filter((n) => n !== '.work'), [], 'no archive was created');
});

test('consistency: a filtered export excludes offloaded and deleted orders and says so in the manifest', async () => {
  const ds = buildDataset(10);
  ds.orders[4].offloadedAt = new Date('2026-02-01T00:00:00Z'); ds.orders[4].offloadPackageId = 'pkg';
  ds.orders[5].deletedAt = new Date('2026-02-01T00:00:00Z');
  const { entries, result } = await gen(ds, ALL);
  assert.equal(csvOf(entries, 'csv/orders.csv').rows.length, 8);
  const codes = result.manifest.exclusions.map((e) => e.code);
  assert.ok(codes.includes('OFFLOADED_ORDERS_EXCLUDED') && codes.includes('DELETED_ORDERS_EXCLUDED'));
  assert.equal(result.manifest.exclusions.find((e) => e.code === 'OFFLOADED_ORDERS_EXCLUDED').count, 1);
});

test('consistency: an order without items is exported as it is and flagged as a warning', async () => {
  const ds = buildDataset(6);
  ds.order_items = ds.order_items.filter((i) => i.orderId !== ds.orders[2].id);
  const { result } = await gen(ds, ALL);
  const w = result.manifest.warnings.find((x) => x.code === 'ORDER_WITHOUT_ITEMS');
  assert.equal(w.count, 1);
  assert.deepEqual(w.sample, [ds.orders[2].id]);
});

test('consistency: a referenced product that no longer exists fails the archive instead of producing a broken one', async () => {
  const ds = buildDataset(8);
  ds.products = ds.products.filter((p) => p.id !== uid(2, 1));
  const root = tmp();
  await assert.rejects(gen(ds, ALL, { root }), (e) => e instanceof CsvArchiveError && e.kind === 'INCONSISTENT' && e.issues[0].code === 'REFERENCE_MISSING');
  assert.deepEqual(readdirSync(root).filter((n) => n !== '.work'), []);
  assert.deepEqual(readdirSync(join(root, '.work')).filter((n) => n.startsWith('CSVA-')), [], 'work files removed');
});

test('consistency: a child row that does not belong to a selected order stops the export', async () => {
  const ds = buildDataset(4);
  const store = makeFakeStore(ds);
  const realSnap = store.withSnapshot.bind(store);
  store.withSnapshot = (fn) => realSnap((reader) => {
    const real = reader.readChunk.bind(reader);
    reader.readChunk = async (...a) => { const c = await real(...a); c.children.payments.push({ ...c.children.payments[0], id: 'stray', orderId: uid(777) }); return c; };
    return fn(reader);
  });
  await assert.rejects(gen(ds, ALL, { store }), (e) => e instanceof CsvArchiveError && e.kind === 'INCONSISTENT');
});

test('preview and confirm guards: empty selection, too many orders, and a changed count are refused', async () => {
  const ds = buildDataset(30);
  await assert.rejects(gen(ds, range('2030-01-01', '2030-01-02')), (e) => e.kind === 'BAD_REQUEST');
  await assert.rejects(gen(ds, ALL, { cfg: { maxOrders: 10 } }), (e) => e.kind === 'TOO_LARGE');
  await assert.rejects(gen(ds, ALL, { expectedOrders: 29 }), (e) => e.kind === 'CHANGED' && /30 orders instead of the 29/.test(e.message));
  const ok = await gen(ds, ALL, { expectedOrders: 30 });
  assert.equal(ok.result.manifest.totals.orders, 30);
});

test('large dataset: 12,000 orders are processed in bounded chunks and the counts add up (no unbounded query)', async () => {
  const ds = buildDataset(12000);
  const chunkLog = [];
  const { entries, result, zipPath } = await gen(ds, { mode: 'FILTER', createdFrom: '2026-01-01', createdTo: '2026-01-31' }, { store: makeFakeStore(ds, { chunkLog }) });
  assert.ok(chunkLog.length >= 24 && Math.max(...chunkLog) <= 500, `chunks of at most 500 (got ${chunkLog.length} chunks, max ${Math.max(...chunkLog)})`);
  assert.equal(chunkLog.reduce((a, b) => a + b, 0), 12000);
  assert.equal(result.manifest.totals.orders, 12000);
  assert.equal(result.manifest.totals.order_items, 24000);
  assert.equal(csvOf(entries, 'csv/orders.csv').rows.length, 12000);
  const ids = new Set(csvOf(entries, 'csv/orders.csv').rows.map((r) => r[0]));
  assert.equal(ids.size, 12000, 'no order exported twice');
  assert.equal(spawnSync('unzip', ['-tq', zipPath], { encoding: 'utf8' }).status, 0, 'a ~20 MB archive passes unzip -t');
});

test('snapshot: orders deleted, edited or added while the archive is generated do NOT leak into it (one snapshot for every file)', async () => {
  const ds = buildDataset(1200);
  const original = JSON.stringify(ds.orders.map((o) => [o.id, o.status, o.total.toString()]));
  const store = makeFakeStore(ds, {
    mutate: (d) => {
      for (const o of d.orders.slice(1100, 1200)) o.deletedAt = new Date();           // deleted after the snapshot
      d.orders[0].status = 'REFUNDED'; d.orders[0].customerName = 'CHANGED LIVE';     // edited after the snapshot
      d.order_items = d.order_items.filter((i) => i.orderId !== uid(5));              // related rows removed after the snapshot
      d.payments.push({ ...d.payments[0], id: 'late-payment', orderId: uid(3) });     // related row added after the snapshot
      d.coupons[0].code = 'CHANGED-LIVE';                                              // reference row edited after the snapshot
      d.products = d.products.filter((p) => p.id !== uid(2, 1));                       // reference row deleted after the snapshot
    },
  });
  const { result, entries } = await gen(ds, ALL, { store });
  assert.equal(store.snapshots, 1, 'exactly one snapshot for the whole generation');
  assert.equal(result.manifest.totals.orders, 1200, 'the deleted orders were still part of the snapshot');
  assert.equal(result.manifest.warnings.some((x) => x.code === 'ORDER_COUNT_CHANGED_DURING_EXPORT'), false, 'no drift warning exists any more: drift cannot happen inside a snapshot');
  const orders = csvOf(entries, 'csv/orders.csv');
  const status = orders.header.indexOf('status'); const name = orders.header.indexOf('customerName');
  assert.equal(orders.rows[0][status], 'COMPLETED');
  assert.notEqual(orders.rows[0][name], 'CHANGED LIVE');
  assert.equal(csvOf(entries, 'csv/payments.csv').rows.some((r) => r[0] === 'late-payment'), false);
  assert.equal(csvOf(entries, 'csv/order_items.csv').rows.filter((r) => r[1] === uid(5)).length, 2, 'items of an order are still those of the snapshot');
  assert.ok(csvOf(entries, 'csv/ref_coupons.csv').rows.some((r) => r[1] === 'WELCOME10'), 'reference rows come from the same snapshot');
  assert.ok(csvOf(entries, 'csv/ref_products.csv').rows.some((r) => r[0] === uid(2, 1)), 'a product deleted after the snapshot is still exported');
  assert.equal(JSON.stringify(ds.orders.map((o) => [o.id, o.status, o.total.toString()])) === original, false, 'the live data really did change (the test is not vacuous)');
  assert.equal(result.manifest.snapshot.consistent, true);
  assert.match(result.manifest.snapshot.scope, /same single database snapshot/);
});

test('snapshot: the manifest describes the snapshot using the store\'s own description and the read window, nothing more', async () => {
  const ds = buildDataset(10);
  const { result } = await gen(ds, ALL);
  const sn = result.manifest.snapshot;
  assert.equal(sn.mechanism, 'in-memory point-in-time copy (test double, not a database)');
  assert.equal(sn.readStartedAt, NOW.toISOString());
  assert.equal(sn.readFinishedAt, NOW.toISOString());
  assert.equal(/tested|verified against/i.test(JSON.stringify(sn)), false);
});

test('snapshot: a snapshot that cannot be held FAILS the archive; nothing is stored, nothing is mixed, the lock is released', async () => {
  const ds = buildDataset(50);
  const root = tmp();
  await assert.rejects(gen(ds, ALL, { root, store: makeFakeStore(ds, { failSnapshot: true }) }), (e) => e instanceof CsvArchiveError && e.kind === 'FAILED' && /snapshot/i.test(e.message));
  assert.deepEqual(readdirSync(root).filter((n) => n !== '.work'), []);
  assert.deepEqual(readdirSync(join(root, '.work')), []);
  const ok = await gen(ds, ALL, { root });
  assert.equal(ok.result.manifest.totals.orders, 50);
});

test('snapshot: if what was counted and what was read disagree, the archive fails instead of reporting drift', async () => {
  const ds = buildDataset(30);
  const store = makeFakeStore(ds);
  const realSnap = store.withSnapshot.bind(store);
  store.withSnapshot = (fn) => realSnap((reader) => {
    const real = reader.summarize.bind(reader);
    reader.summarize = async (...a) => { const r = await real(...a); return { ...r, eligibleOrders: r.eligibleOrders + 1 }; }; // a snapshot that did not hold: the count is from another moment
    return fn(reader);
  });
  const root = tmp();
  await assert.rejects(gen(ds, ALL, { root, store }), (e) => e instanceof CsvArchiveError && e.kind === 'INCONSISTENT' && /snapshot counted 31 orders but 30 were read/.test(e.message));
  assert.deepEqual(readdirSync(root).filter((n) => n !== '.work'), []);
  assert.deepEqual(readdirSync(join(root, '.work')), []);
});

test('snapshot: the store interface offers no read outside a snapshot (no per-chunk reads, no unsnapshotted reads)', () => {
  const store = makeFakeStore(buildDataset(3));
  assert.equal(typeof store.readChunk, 'undefined');
  assert.equal(typeof store.summarize, 'undefined');
  assert.equal(typeof store.readRefs, 'undefined');
  assert.equal(store.liveReads, 0);
});

test('snapshot (Prisma store, mock client): ONE interactive REPEATABLE READ transaction carries every read; no read touches the plain client', async () => {
  const { PrismaCsvArchiveStore, DEFAULT_SNAPSHOT_TIMEOUT_MS } = await import('./csv-archive.prisma-store.ts');
  const calls = [];
  const mkDelegate = (name, rows = []) => ({
    findMany: async (a) => { calls.push([name, 'findMany']); return typeof rows === 'function' ? rows(a) : rows; },
    count: async () => { calls.push([name, 'count']); return 0; },
  });
  const o = { id: 'o1', createdAt: new Date('2026-01-01T00:00:00Z') };
  const tx = {
    order: { ...mkDelegate('order', (a) => (a?.take === 500 ? [o] : [])), count: async () => { calls.push(['order', 'count']); return 1; } },
    orderItem: mkDelegate('orderItem'), payment: mkDelegate('payment'), invoice: mkDelegate('invoice'), orderEvent: mkDelegate('orderEvent'),
    stockLedger: mkDelegate('stockLedger'), invoiceDelivery: mkDelegate('invoiceDelivery'), orderPrintLog: mkDelegate('orderPrintLog'),
    orderPlatform: mkDelegate('orderPlatform'), store: mkDelegate('store'), coupon: mkDelegate('coupon'), deliveryCharge: mkDelegate('deliveryCharge'),
    campaign: mkDelegate('campaign'), inventory: mkDelegate('inventory'), productVariation: mkDelegate('productVariation'), product: mkDelegate('product'),
  };
  const outside = [];
  const plain = new Proxy({}, { get: (_t, k) => { if (k === '$transaction') return undefined; outside.push(String(k)); return undefined; } });
  const txOptions = [];
  let transactions = 0;
  plain.$transaction = undefined;
  const prisma = new Proxy(plain, { get: (_t, k) => (k === '$transaction' ? async (fn, opt) => { transactions++; txOptions.push(opt); return fn(tx); } : (() => { outside.push(String(k)); return undefined; })()) });
  const store = new PrismaCsvArchiveStore(prisma, 123_000);
  assert.match(store.snapshotDescription, /REPEATABLE READ/);
  const out = await store.withSnapshot(async (r) => {
    const sum = await r.summarize({ mode: 'FILTER', createdFrom: '2026-01-01', createdTo: '2026-01-31' });
    const chunk = await r.readChunk({ mode: 'FILTER', createdFrom: '2026-01-01', createdTo: '2026-01-31' }, null, 500);
    const refs = [];
    for (const k of ['platforms', 'stores', 'coupons', 'delivery_zones', 'campaigns', 'inventory', 'variations', 'products']) refs.push(await r.readRefs(k, ['x']));
    return { sum, chunk, refs };
  });
  assert.equal(transactions, 1, 'exactly one transaction');
  assert.deepEqual(txOptions[0], { isolationLevel: 'RepeatableRead', timeout: 123_000, maxWait: 10_000 });
  assert.deepEqual(outside, [], 'nothing was read outside the transaction client');
  assert.equal(out.chunk.orders.length, 1);
  for (const d of ['orderPlatform', 'store', 'coupon', 'deliveryCharge', 'campaign', 'inventory', 'productVariation', 'product']) assert.ok(calls.some(([n]) => n === d), `${d} read through the transaction`);
  assert.equal(DEFAULT_SNAPSHOT_TIMEOUT_MS, 600_000);
});

test('snapshot (Prisma store, mock client): a timed-out or closed transaction becomes a FAILED archive error; other errors pass through unchanged', async () => {
  const { PrismaCsvArchiveStore } = await import('./csv-archive.prisma-store.ts');
  const mk = (err) => new PrismaCsvArchiveStore({ $transaction: async () => { throw err; } });
  await assert.rejects(mk(Object.assign(new Error('Transaction API error: Transaction already closed'), { code: 'P2028' })).withSnapshot(async () => 1), (e) => e instanceof CsvArchiveError && e.kind === 'FAILED' && /snapshot/i.test(e.message));
  const other = new Error('connection refused');
  await assert.rejects(mk(other).withSnapshot(async () => 1), (e) => e === other);
  const own = new CsvArchiveError('TOO_LARGE', 'x');
  await assert.rejects(new PrismaCsvArchiveStore({ $transaction: async (fn) => fn({}) }).withSnapshot(async () => { throw own; }), (e) => e === own);
});

// ------------------------------------------------------------------------------------------------ failure handling
test('failure: a database error mid-export leaves no archive, no work files, releases the lock, and changes no data', async () => {
  const ds = buildDataset(1500);
  const before = JSON.stringify(ds);
  const root = tmp();
  const store = makeFakeStore(ds, { failAtChunk: 2 });
  await assert.rejects(gen(ds, ALL, { root, store }), /simulated database failure/);
  assert.deepEqual(readdirSync(root).filter((n) => n !== '.work'), [], 'no archive directory');
  assert.deepEqual(readdirSync(join(root, '.work')), [], 'no work folder, no stale lock');
  assert.equal(JSON.stringify(ds), before, 'source data is untouched');
  assert.equal(store.writes, 0);
  // the next run works (lock was released)
  const ok = await gen(ds, ALL, { root });
  assert.equal(ok.result.manifest.totals.orders, 1500);
});

test('failure: the store interface has no write method, so an export cannot change source data', async () => {
  const ds = buildDataset(300);
  const before = JSON.stringify(ds);
  const store = makeFakeStore(ds);
  assert.deepEqual(Object.keys(store).sort(), ['liveReads', 'snapshotDescription', 'snapshots', 'withSnapshot', 'writes']);
  await gen(ds, ALL, { store });
  assert.equal(JSON.stringify(ds), before);
});

test('failure: a second generation while one is running is refused; a crashed run\'s stale lock is taken over', async () => {
  const root = tmp();
  const storage = new CsvArchiveStorage(root);
  const release = await storage.acquireLock('CSVA-20261204-AAAAAA', NOW);
  await assert.rejects(storage.acquireLock('CSVA-20261204-BBBBBB', NOW), (e) => e instanceof StorageError && e.kind === 'LOCKED');
  await assert.rejects(gen(buildDataset(3), ALL, { root }), (e) => e instanceof StorageError && e.kind === 'LOCKED');
  await release();
  const again = await storage.acquireLock('CSVA-20261204-CCCCCC', NOW);
  await again();
  // abandoned lock (older than 2 h)
  writeFileSync(join(root, '.work', '.lock'), '{}');
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  const { utimesSync } = await import('node:fs');
  utimesSync(join(root, '.work', '.lock'), old, old);
  const taken = await storage.acquireLock('CSVA-20261204-DDDDDD', new Date());
  await taken();
});

test('failure: stale work folders from a crashed run are swept; recent ones are left alone', async () => {
  const root = tmp();
  const storage = new CsvArchiveStorage(root);
  const old = join(root, '.work', 'CSVA-20260101-AAAAAA'); const fresh = join(root, '.work', 'CSVA-20261204-BBBBBB');
  mkdirSync(old, { recursive: true }); mkdirSync(fresh, { recursive: true });
  const { utimesSync } = await import('node:fs');
  const t = new Date(Date.now() - 3 * 24 * 3600 * 1000); utimesSync(old, t, t);
  assert.equal(await storage.sweepStaleWork(new Date()), 1);
  assert.equal(existsSync(old), false); assert.equal(existsSync(fresh), true);
});

test('storage: finished archives are never overwritten', async () => {
  const root = tmp();
  const storage = new CsvArchiveStorage(root);
  const a = join(root, 'a.part'); const b = join(root, 'b.part');
  writeFileSync(a, 'first'); writeFileSync(b, 'second');
  await storage.commit('CSVA-20261204-ABCDEF', a);
  await assert.rejects(storage.commit('CSVA-20261204-ABCDEF', b), (e) => e instanceof StorageError && e.kind === 'EXISTS');
  assert.equal(readFileSync(storage.pathOf('CSVA-20261204-ABCDEF'), 'utf8'), 'first');
});

// ------------------------------------------------------------------------------------------------ storage safety and access
test('storage: archives are addressed by a strict code; traversal and arbitrary paths are impossible', async () => {
  const storage = new CsvArchiveStorage(tmp());
  for (const bad of ['../etc/passwd', '..%2f..%2fetc', 'CSVA-20261204-ABCDEF/../x', '/etc/passwd', 'CSVA-20261204-abcdef', 'CSVA-2026120-ABCDEF', 'CSVA-20261204-ABCDEFG', 'CSVA-20261204-ABCDEF.zip', 'x\0y', '', 'CSVA-20261204-ABCDEF\n']) {
    assert.equal(isValidCode(bad), false, JSON.stringify(bad));
    assert.throws(() => storage.keyOf(bad), StorageError);
    await assert.rejects(storage.openDownload(bad), StorageError);
  }
  assert.equal(storage.keyOf('CSVA-20261204-ABCDEF'), '2026/12/CSVA-20261204-ABCDEF.zip');
  await assert.rejects(storage.openDownload('CSVA-20261204-ABCDEF'), (e) => e.kind === 'NOT_FOUND');
});

test('storage: listing shows only real archives (newest first, paged) with their manifest; unrelated files are ignored', async () => {
  const root = tmp();
  const storage = new CsvArchiveStorage(root);
  const ds = buildDataset(5);
  const codes = [];
  for (let i = 0; i < 3; i++) { const r = await gen(ds, ALL, { root }); codes.push(r.result.code); }
  mkdirSync(join(root, '2026', '12'), { recursive: true });
  writeFileSync(join(root, '2026', '12', 'notes.txt'), 'x'); writeFileSync(join(root, '2026', '12', 'CSVA-bad.zip'), 'x');
  const page = await storage.list(1, 2);
  assert.equal(page.total, 3);
  assert.equal(page.items.length, 2);
  assert.ok(page.items.every((i) => i.readable && i.manifest.archiveType === 'bikubuy-order-csv-archive'));
  assert.deepEqual(page.items.map((i) => i.code), [...codes].sort().reverse().slice(0, 2));
  const m = await storage.readManifest(codes[0]);
  assert.equal(m.totals.orders, 5);
  const dl = await storage.openDownload(codes[0]);
  assert.equal(dl.bytes, statSync(storage.pathOf(codes[0])).size);
  dl.stream.destroy();
});

test('zip writer: multi-megabyte files stream correctly (unzip -t, CRC) and unsafe or duplicate names are refused', async () => {
  const root = tmp();
  const big = join(root, 'big.csv');
  const line = 'x'.repeat(95) + '\r\n';
  writeFileSync(big, line.repeat(100000)); // ~9.6 MB
  const out = join(root, 'big.zip');
  const w = new ZipFileWriter(out, NOW);
  await w.open();
  await w.addBuffer('manifest.json', '{"ok":true}');
  const { bytes } = await w.addFile('csv/big.csv', big);
  await assert.rejects(w.addFile('csv/big.csv', big), /duplicate/);
  await assert.rejects(w.addBuffer('../evil.csv', 'x'), /unsafe/);
  await assert.rejects(w.addBuffer('/abs.csv', 'x'), /unsafe/);
  await w.finish();
  assert.equal(bytes, line.length * 100000);
  assert.equal(spawnSync('unzip', ['-tq', out], { encoding: 'utf8' }).status, 0);
  assert.equal(readZip(readFileSync(out)).get('csv/big.csv').length, bytes);
  assert.equal((await readZipEntryFromFile(out, 'manifest.json')).toString(), '{"ok":true}');
  await assert.rejects(readZipEntryFromFile(out, 'missing.txt'), /not found/);
  writeFileSync(join(root, 'junk.zip'), Buffer.alloc(100, 1));
  await assert.rejects(readZipEntryFromFile(join(root, 'junk.zip'), 'manifest.json'));
});

// ------------------------------------------------------------------------------------------------ input validation
test('validation: selections are validated on the server', () => {
  const v = (x) => validateSelection(x, STATUSES);
  const id = uid(1);
  assert.deepEqual(v({ mode: 'FILTER', createdFrom: '2026-01-01', createdTo: '2026-01-31', status: 'COMPLETED' }), { mode: 'FILTER', createdFrom: '2026-01-01', createdTo: '2026-01-31', status: 'COMPLETED' });
  assert.deepEqual(v({ mode: 'SELECTED', orderIds: [id, id.toUpperCase(), uid(2)] }), { mode: 'SELECTED', orderIds: [uid(1), uid(2)] });
  for (const bad of [null, {}, { mode: 'ALL' }, { mode: 'FILTER' }, { mode: 'FILTER', createdFrom: '2026-02-30' }, { mode: 'FILTER', createdFrom: '2026-1-1' }, { mode: 'FILTER', createdFrom: '2026-03-01', createdTo: '2026-02-01' },
    { mode: 'FILTER', createdFrom: '2026-01-01', status: 'NOPE' }, { mode: 'FILTER', createdFrom: '2026-01-01', orderIds: [id] }, { mode: 'FILTER', createdFrom: "2026-01-01'; DROP TABLE orders;--" },
    { mode: 'SELECTED' }, { mode: 'SELECTED', orderIds: [] }, { mode: 'SELECTED', orderIds: ['not-a-uuid'] }, { mode: 'SELECTED', orderIds: ['../../x'] },
    { mode: 'SELECTED', orderIds: [id], status: 'COMPLETED' }, { mode: 'SELECTED', orderIds: Array.from({ length: 1001 }, (_, i) => uid(i)) }, { mode: 'SELECTED', orderIds: 'x' }]) {
    assert.throws(() => v(bad), (e) => e instanceof CsvArchiveError && e.kind === 'BAD_REQUEST', JSON.stringify(bad)?.slice(0, 80));
  }
  assert.equal(isRealDay('2024-02-29'), true); assert.equal(isRealDay('2025-02-29'), false);
});

test('manifest builder: a selection with many ids lists none (the count stays), filters are echoed exactly', () => {
  const ids = Array.from({ length: 1500 }, (_, i) => uid(i));
  const base = { code: 'CSVA-20261204-ABCDEF', createdAt: NOW, actorId: null, source: { environment: null, database: null }, dateRange: { from: null, to: null }, files: [], exclusions: [], warnings: [], stats: newEncodeStats(), snapshot: { description: 'x', startedAt: NOW, finishedAt: NOW } };
  const m = buildManifest({ ...base, selection: { mode: 'SELECTED', orderIds: ids }, selectedCount: 1500 });
  assert.equal(m.selection.orderIds, undefined);
  assert.equal(m.selection.selectedOrders, 1500);
  assert.equal(m.createdBy, null);
});

// ------------------------------------------------------------------------------------------------ wiring (source-level)
test('wiring: every route needs auth + admin role + orders.csv_archive; download is audited before streaming; failures and creates are audited', () => {
  const c = strip(read('./csv-archive.controller.ts'));
  assert.match(c, /@UseGuards\(JwtAuthGuard\)/);
  assert.match(c, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN\)\s*\n@Controller\('csv-archive'\)/);
  const routes = [...c.matchAll(/@(Get|Post)\('([^']*)'\)([^\n]*)/g)];
  assert.equal(routes.length, 7);
  for (const r of routes) assert.match(r[3], /@RequirePermissions\('orders\.csv_archive'\)/, `${r[1]} ${r[2]}`);
  assert.equal(/@Delete|@Put|@Patch/.test(c), false, 'no mutating verbs other than the archive POSTs');
  const s = strip(read('./csv-archive.service.ts'));
  for (const a of ['csv_archive.create', 'csv_archive.download', 'csv_archive.failed']) assert.ok(s.includes(`'${a}'`), a);
  assert.ok(s.indexOf('csv_archive.download') < s.indexOf('return d;'), 'download is audited before the stream is handed out');
  assert.match(s, /if \(!isValidCode\(code\)\) throw new NotFoundException/);
  assert.match(s, /dto\.confirm !== true/);
  assert.match(strip(read('../../app.module.ts')), /CsvArchiveModule,/);
});

test('wiring: the Prisma store reads only; the engine and format never touch Prisma, orders, stock, payments or Phase 07 offloading state', () => {
  const store = strip(read('./csv-archive.prisma-store.ts'));
  assert.equal(/\.(create|createMany|update|updateMany|delete|deleteMany|upsert)\(|\$executeRaw|\$queryRaw|\$queryRawUnsafe|\$executeRawUnsafe/.test(store), false, 'no write or raw SQL');
  for (const f of ['./csv-archive.engine.ts', './csv-archive.format.ts', './csv-archive.tables.ts', './csv-archive.zip.ts', './csv-archive.storage.ts', './csv-archive.selection.ts']) {
    const s = strip(read(f));
    const imports = [...s.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    assert.equal(imports.some((i) => /prisma|@nestjs|orders\.service|inventory|payment|stock|notification|mail|courier/i.test(i)), false, `${f}: ${imports.join(', ')}`);
  }
  // only the pure Phase 07 helpers are reused; the offloading service / store / tables are not touched
  const all = ['./csv-archive.engine.ts', './csv-archive.format.ts', './csv-archive.zip.ts', './csv-archive.storage.ts', './csv-archive.service.ts', './csv-archive.prisma-store.ts'].map((f) => strip(read(f))).join('\n');
  const off = [...all.matchAll(/from '\.\.\/order-offloading\/([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(off)].sort(), ['offload.util', 'offload.zip']);
  const offloading = ['../order-offloading/order-offloading.service.ts', '../order-offloading/offload.package.ts', '../order-offloading/offload.prisma-store.ts', '../order-offloading/order-offloading.controller.ts'].map((f) => read(f)).join('\n');
  assert.equal(/csv-archive|CsvArchive/.test(offloading), false, 'Phase 07 does not know about the CSV archive');
  assert.equal(/offloadedAt:\s*(new Date|\{ not: null \}\s*\}\s*,\s*data)/.test(store), false);
});

test('wiring: dedicated permission is in the catalog and the seed (idempotent upsert by unique key); there is NO migration for it', () => {
  const cat = read('../rbac/permission-catalog.ts');
  assert.match(cat, /key: 'orders\.csv_archive'/);
  assert.match(cat, /p\.key !== 'orders\.csv_archive'/);
  assert.equal((cat.match(/key: 'orders\.csv_archive'/g) ?? []).length, 1, 'registered exactly once');
  const seed = read('../../../prisma/seed.ts');
  assert.match(seed, /for \(const p of PERMISSION_CATALOG\) \{\s*const rec = await prisma\.rbacPermission\.upsert\(\{\s*where: \{ key: p\.key \}/, 'the seed upserts every catalog permission by its key');
  assert.match(read('../../../prisma/schema.prisma'), /model RbacPermission \{[\s\S]*?key\s+String\s+@unique/, 'key is unique, so the upsert can never create a second row');
  assert.equal(existsSync(new URL('../../../prisma/migrations/20270127010000_csv_archive_permission', import.meta.url)), false, 'the migration folder is gone');
  const migrations = readdirSync(new URL('../../../prisma/migrations', import.meta.url));
  assert.equal(migrations.some((m) => /csv_archive/.test(m)), false);
  assert.equal(JSON.stringify(JSON.parse(read('../../../prisma/migration-checksums.json'))).includes('csv_archive'), false, 'no lock entry either');
});

test('permission catalog: every key is unique, so seeding twice cannot duplicate a permission', async () => {
  const { PERMISSION_CATALOG } = await import('../rbac/permission-catalog.ts');
  const keys = PERMISSION_CATALOG.map((p) => p.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(keys.filter((k) => k === 'orders.csv_archive').length, 1);
});

test('seed idempotency (mock client): running the permission loop twice leaves one row per key', async () => {
  const { PERMISSION_CATALOG } = await import('../rbac/permission-catalog.ts');
  const table = new Map();
  const rbacPermission = { upsert: async ({ where, update, create }) => { const cur = table.get(where.key); if (cur) { Object.assign(cur, update); return cur; } const row = { id: `id-${table.size + 1}`, ...create }; table.set(where.key, row); return row; } };
  // the exact loop of prisma/seed.ts (verified to be present by the wiring test above)
  for (let run = 0; run < 2; run++) for (const p of PERMISSION_CATALOG) await rbacPermission.upsert({ where: { key: p.key }, update: { module: p.module, resource: p.resource, action: p.action, description: p.description }, create: p });
  assert.equal(table.size, PERMISSION_CATALOG.length);
  assert.ok(table.has('orders.csv_archive'));
});

// ------------------------------------------------------------------------------------------------ reference completeness
test('references: stores, coupons, delivery zones, campaigns and inventory referenced by the exported rows are exported with their original ids and ONLY those', async () => {
  const ds = buildDataset(30);
  const { entries, result } = await gen(ds, ALL);
  const ids = (name) => new Set(csvOf(entries, name).rows.map((r) => r[0]));
  assert.deepEqual([...ids('csv/ref_stores.csv')], [uid(1, 9)]);
  assert.deepEqual([...ids('csv/ref_coupons.csv')], [uid(1, 15)]);
  assert.deepEqual([...ids('csv/ref_delivery_zones.csv')], [uid(1, 16)]);
  assert.deepEqual([...ids('csv/ref_campaigns.csv')], [uid(1, 17)]);
  assert.deepEqual([...ids('csv/ref_inventory.csv')], [uid(1, 11)]);
  for (const unrelated of [uid(2, 9), uid(2, 15), uid(2, 16), uid(2, 17)]) for (const f of ['stores', 'coupons', 'delivery_zones', 'campaigns']) assert.equal(ids(`csv/ref_${f}.csv`).has(unrelated), false, `${unrelated} is not referenced`);
  // every foreign key of every exported row resolves INSIDE the package
  const orders = csvOf(entries, 'csv/orders.csv'); const items = csvOf(entries, 'csv/order_items.csv'); const ledger = csvOf(entries, 'csv/stock_ledger.csv');
  const col = (t, n) => t.header.indexOf(n);
  for (const r of orders.rows) {
    assert.ok(ids('csv/ref_stores.csv').has(r[col(orders, 'storeId')]));
    const c = r[col(orders, 'couponId')]; if (c !== null) assert.ok(ids('csv/ref_coupons.csv').has(c));
    const z = r[col(orders, 'deliveryZoneId')]; if (z !== null) assert.ok(ids('csv/ref_delivery_zones.csv').has(z));
  }
  for (const r of items.rows) { const c = r[col(items, 'campaignId')]; if (c !== null) assert.ok(ids('csv/ref_campaigns.csv').has(c)); }
  for (const r of ledger.rows) assert.ok(ids('csv/ref_inventory.csv').has(r[col(ledger, 'inventoryId')]));
  // the chain inventory -> variation -> product closes inside the package
  for (const r of csvOf(entries, 'csv/ref_inventory.csv').rows) assert.ok(ids('csv/ref_product_variations.csv').has(r[1]));
  for (const r of csvOf(entries, 'csv/ref_product_variations.csv').rows) assert.ok(ids('csv/ref_products.csv').has(r[1]));
  // coupon / zone / campaign rows keep customer data out
  assert.deepEqual(csvOf(entries, 'csv/ref_coupons.csv').header, ['id', 'code', 'discountType', 'discountValue', 'discountScope']);
  assert.equal(result.manifest.totals.ref_stores, 1);
});

test('references: a coupon used by no exported order is not exported (selection by order)', async () => {
  const ds = buildDataset(10);
  const evenOrder = ds.orders.find((o) => o.couponId === null);
  const { entries } = await gen(ds, { mode: 'SELECTED', orderIds: [evenOrder.id] });
  assert.equal(csvOf(entries, 'csv/ref_coupons.csv').rows.length, 0);
  assert.equal(csvOf(entries, 'csv/orders.csv').rows.length, 1);
});

test('references: a referenced store, coupon, zone, campaign or inventory row that does not exist fails the archive; nothing is stored', async () => {
  for (const [key, id, code] of [['stores', uid(1, 9), 'store'], ['coupons', uid(1, 15), 'coupon'], ['delivery_zones', uid(1, 16), 'delivery zone'], ['campaigns', uid(1, 17), 'campaign'], ['inventory', uid(1, 11), 'inventory']]) {
    const ds = buildDataset(6);
    ds[key] = ds[key].filter((r) => r.id !== id);
    const root = tmp();
    await assert.rejects(gen(ds, ALL, { root }), (e) => e instanceof CsvArchiveError && e.kind === 'INCONSISTENT' && e.issues.some((i) => i.code === 'REFERENCE_MISSING' && i.message.includes(code)), key);
    assert.deepEqual(readdirSync(root).filter((n) => n !== '.work'), [], key);
  }
});

test('references: the manifest and README state exactly what is included and what is excluded, and why', async () => {
  const ds = buildDataset(20);
  const { entries, result } = await gen(ds, ALL);
  const m = result.manifest;
  assert.deepEqual(m.references.included.map((r) => r.table).sort(), ['campaigns', 'coupons', 'delivery_charges', 'inventory', 'order_platforms', 'product_variations', 'products', 'stores']);
  for (const r of m.references.included) { assert.equal(r.records, m.totals[ARCHIVE_TABLES.find((d) => d.file === r.file).entity]); assert.ok(r.referencedBy.length > 0); }
  assert.deepEqual(m.references.included.find((r) => r.table === 'stores').referencedBy, ['orders.storeId']);
  assert.deepEqual(m.references.excluded.map((r) => r.table), ['users', 'order import batches / rows', 'order offload packages (Phase 07)', 'print and invoice-send batches']);
  for (const r of m.references.excluded) assert.ok(r.reason.length > 20);
  const readme = entries.get('README.txt').toString('utf8');
  for (const f of ['ref_stores.csv', 'ref_coupons.csv', 'ref_delivery_zones.csv', 'ref_campaigns.csv', 'ref_inventory.csv']) assert.ok(readme.includes(f), f);
  assert.match(readme, /users:.*orders\.customerId/);
  assert.match(readme, /ONE database snapshot/);
  // every foreign key that is NOT in the archive is covered by an excluded entry (nothing is left unexplained)
  const explained = new Set(m.references.excluded.flatMap((e) => e.referencedBy));
  for (const def of ARCHIVE_TABLES) for (const f of def.foreignKeys.filter((x) => !x.inArchive)) assert.ok(explained.has(`${def.entity}.${f.column}`), `${def.entity}.${f.column} is explained in references.excluded`);
});

test('references: every Prisma relation of the exported order models is either exported or listed as excluded (schema check)', () => {
  const schema = read('../../../prisma/schema.prisma');
  const model = (name) => schema.match(new RegExp(`model ${name} \\{([\\s\\S]*?)\\n\\}`))[1];
  const rels = (name) => [...model(name).matchAll(/@relation\([^)]*fields:\s*\[(\w+)\][^)]*references:\s*\[\w+\]/g)].map((m) => m[1]);
  const exported = new Set(ARCHIVE_TABLES.flatMap((d) => d.foreignKeys.map((f) => `${d.model}.${f.column}`)));
  const byModel = { Order: ORDERS, OrderItem: ARCHIVE_TABLES.find((d) => d.model === 'OrderItem'), StockLedger: ARCHIVE_TABLES.find((d) => d.model === 'StockLedger') };
  for (const m of ['Order', 'OrderItem', 'Payment', 'Invoice', 'OrderEvent', 'StockLedger']) {
    for (const col of rels(m)) {
      const def = ARCHIVE_TABLES.find((d) => d.model === m);
      assert.ok(def.foreignKeys.some((f) => f.column === col), `${m}.${col} has a documented foreign key entry`);
    }
  }
  assert.ok(exported.size > 0 && byModel.Order);
});
