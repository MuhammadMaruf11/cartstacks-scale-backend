// Order-offloading package: build and verify (PHASE 11EH). Pure (Buffer in / Buffer out).
//
// Layout of the ZIP (everything is plain UTF-8 text so a package stays readable without this application):
//   manifest.json          package id/code, creation info, counts, one entry per order (file, sha256, coreSha256, counts)
//   checksums.sha256       "<sha256>  <file>" for every other file (verifiable with `sha256sum -c`)
//   README.txt             what the package is and how it was verified
//   orders.csv / order_items.csv / payments.csv   spreadsheet views of the same data (regenerated and compared on verify)
//   orders/<orderId>.json  the COMPLETE record of one order: order row, items, payments, invoice, history events, customer
//                          snapshot, platform / store / coupon / delivery-zone references, product + variation references,
//                          stock-ledger lines, review links and audit-log lines.
import { csvRow, CSV_BOM } from '../accounting/csv.util';
import { createZip, readZip, ZipError } from './offload.zip';
import { PACKAGE_FORMAT_VERSION, coreDigest, sha256Hex, toCents, type Rec } from './offload.util';

export interface OrderBundle {
  order: Rec;
  items: Rec[];
  payments: Rec[];
  invoice: Rec | null;
  events: Rec[];
  customer: Rec | null;
  platform: Rec | null;
  store: Rec | null;
  coupon: Rec | null;
  deliveryZone: Rec | null;
  productRefs: Rec[];
  variationRefs: Rec[];
  stockLedger: Rec[];
  reviews: Rec[];
  auditLogs: Rec[];
}

export interface ManifestOrderEntry {
  orderId: string;
  orderNumber: string;
  platformKey: string | null;
  status: string;
  paymentStatus: string;
  total: string;
  createdAt: string;
  file: string;
  sha256: string;
  coreSha256: string;
  counts: { items: number; payments: number; events: number; invoice: number };
}
export interface PackageManifest {
  formatVersion: number;
  packageId: string;
  packageCode: string;
  createdAt: string;
  trigger: 'MANUAL' | 'AUTO';
  createdById: string | null;
  source: { app: string; phase: string };
  orderCount: number;
  totals: { items: number; payments: number; events: number; invoices: number; orderTotalCents: number };
  dateRange: { from: string | null; to: string | null };
  files: { name: string; sha256: string; bytes: number }[];
  checksumsSha256: string;
  orders: ManifestOrderEntry[];
}

export const orderFileName = (orderId: string) => `orders/${orderId}.json`;
const ORDERS_CSV = 'orders.csv';
const ITEMS_CSV = 'order_items.csv';
const PAYMENTS_CSV = 'payments.csv';
const platformKeyOf = (b: OrderBundle): string | null =>
  b.platform?.key ?? (b.order.importSource ? String(b.order.importSource) : b.order.sourcePlatform ? String(b.order.sourcePlatform) : null);

// ------------------------------------------------------------------------------------------------------ CSV views
const ORDER_COLS = [
  'orderNumber', 'orderId', 'platform', 'platformOrderId', 'externalOrderNumber', 'status', 'paymentStatus', 'createdAt',
  'customerName', 'customerPhone', 'customerEmail', 'shippingAddress', 'subtotal', 'discountAmount', 'deliveryCharge',
  'platformFee', 'total', 'paymentMethod', 'couponCode', 'deliveryZone', 'courierName', 'trackingNumber', 'courierStatus',
  'invoiceNumber', 'itemCount', 'paymentCount',
  'feeKind', // MP11 (appended, so older columns keep their position): what `platformFee` is - COD | PLATFORM
];
const ITEM_COLS = ['orderNumber', 'orderId', 'itemId', 'productId', 'productName', 'sku', 'variationId', 'variationLabel', 'unitPrice', 'quantity', 'lineTotal'];
const PAY_COLS = ['orderNumber', 'orderId', 'paymentId', 'gateway', 'amount', 'status', 'transactionId', 'source', 'reason', 'createdAt'];

export function buildCsvViews(bundles: OrderBundle[]): { orders: string; items: string; payments: string } {
  let o = CSV_BOM + csvRow(ORDER_COLS);
  let i = CSV_BOM + csvRow(ITEM_COLS);
  let p = CSV_BOM + csvRow(PAY_COLS);
  for (const b of bundles) {
    const r = b.order;
    o += csvRow([
      r.orderNumber, r.id, platformKeyOf(b), r.platformOrderId ?? r.externalOrderId, r.externalOrderNumber, r.status, r.paymentStatus, r.createdAt,
      r.customerName, r.customerPhone, r.customerEmail, r.shippingAddress, r.subtotal, r.discountAmount, r.deliveryCharge,
      r.platformFee, r.total, r.paymentMethodSnapshot, r.couponCodeSnapshot ?? b.coupon?.code, r.deliveryZoneNameSnapshot ?? b.deliveryZone?.name,
      r.courierName, r.trackingNumber, r.courierStatus, b.invoice?.invoiceNumber, b.items.length, b.payments.length,
      r.feeKind ?? 'PLATFORM',
    ]);
    for (const it of b.items) {
      i += csvRow([r.orderNumber, r.id, it.id, it.productId, it.productNameSnapshot, it.skuSnapshot, it.productVariationId, it.variationLabelSnapshot, it.unitPrice, it.quantity, it.lineTotal]);
    }
    for (const py of b.payments) {
      p += csvRow([r.orderNumber, r.id, py.id, py.gateway, py.amount, py.status, py.txnId, py.source, py.reason, py.createdAt]);
    }
  }
  return { orders: o, items: i, payments: p };
}

// ------------------------------------------------------------------------------------------------------ build
export interface BuildInput {
  packageId: string;
  packageCode: string;
  createdAt: Date;
  trigger: 'MANUAL' | 'AUTO';
  createdById: string | null;
  bundles: OrderBundle[];
}

export function buildPackage(input: BuildInput): { zip: Buffer; manifest: PackageManifest } {
  const { bundles } = input;
  if (bundles.length === 0) throw new Error('a package needs at least one order');
  const seenIds = new Set<string>();
  for (const b of bundles) {
    if (seenIds.has(b.order.id)) throw new Error(`order ${b.order.id} is listed twice`);
    seenIds.add(b.order.id);
  }
  const sorted = [...bundles].sort((a, b) => String(a.order.orderNumber).localeCompare(String(b.order.orderNumber)) || String(a.order.id).localeCompare(String(b.order.id)));

  const files: { name: string; data: Buffer }[] = [];
  const entries: ManifestOrderEntry[] = [];
  for (const b of sorted) {
    const name = orderFileName(b.order.id);
    const data = Buffer.from(JSON.stringify({ formatVersion: PACKAGE_FORMAT_VERSION, packageId: input.packageId, orderId: b.order.id, ...b }, null, 1), 'utf8');
    files.push({ name, data });
    entries.push({
      orderId: b.order.id,
      orderNumber: String(b.order.orderNumber),
      platformKey: platformKeyOf(b),
      status: String(b.order.status),
      paymentStatus: String(b.order.paymentStatus),
      total: String(b.order.total),
      createdAt: String(b.order.createdAt),
      file: name,
      sha256: sha256Hex(data),
      coreSha256: coreDigest(b),
      counts: { items: b.items.length, payments: b.payments.length, events: b.events.length, invoice: b.invoice ? 1 : 0 },
    });
  }
  const csv = buildCsvViews(sorted);
  files.push({ name: ORDERS_CSV, data: Buffer.from(csv.orders, 'utf8') }, { name: ITEMS_CSV, data: Buffer.from(csv.items, 'utf8') }, { name: PAYMENTS_CSV, data: Buffer.from(csv.payments, 'utf8') });

  const checksums = files.map((f) => `${sha256Hex(f.data)}  ${f.name}`).join('\n') + '\n';
  const dates = sorted.map((b) => String(b.order.createdAt)).sort();
  const manifest: PackageManifest = {
    formatVersion: PACKAGE_FORMAT_VERSION,
    packageId: input.packageId,
    packageCode: input.packageCode,
    createdAt: input.createdAt.toISOString(),
    trigger: input.trigger,
    createdById: input.createdById,
    source: { app: 'bikubuy-backend', phase: '11EH' },
    orderCount: sorted.length,
    totals: {
      items: entries.reduce((s, e) => s + e.counts.items, 0),
      payments: entries.reduce((s, e) => s + e.counts.payments, 0),
      events: entries.reduce((s, e) => s + e.counts.events, 0),
      invoices: entries.reduce((s, e) => s + e.counts.invoice, 0),
      orderTotalCents: entries.reduce((s, e) => s + (toCents(e.total) ?? 0), 0),
    },
    dateRange: { from: dates[0] ?? null, to: dates[dates.length - 1] ?? null },
    files: files.map((f) => ({ name: f.name, sha256: sha256Hex(f.data), bytes: f.data.length })),
    checksumsSha256: sha256Hex(checksums),
    orders: entries,
  };
  const readme = [
    `Order offloading package ${input.packageCode}`,
    `Package id : ${input.packageId}`,
    `Created    : ${manifest.createdAt} (${input.trigger})`,
    `Orders     : ${manifest.orderCount}   items: ${manifest.totals.items}   payments: ${manifest.totals.payments}`,
    '',
    'manifest.json       index of every order in this package, with checksums and record counts',
    'checksums.sha256    sha256 of every file; verify with: sha256sum -c checksums.sha256',
    'orders/<id>.json    the complete record of one order (the authoritative data used for restore)',
    '*.csv               spreadsheet views (UTF-8 with BOM, opens in Excel); regenerated and compared during verification',
    '',
    'Do not edit these files: a restore re-verifies every checksum first and refuses a package that was changed.',
    '',
  ].join('\n');
  const zip = createZip(
    [
      { name: 'manifest.json', data: JSON.stringify(manifest, null, 1) },
      { name: 'checksums.sha256', data: checksums },
      { name: 'README.txt', data: readme },
      ...files,
    ],
    input.createdAt,
  );
  return { zip, manifest };
}

// ------------------------------------------------------------------------------------------------------ verify
export interface VerifyIssue {
  code: string;
  message: string;
  orderId?: string;
}
export interface VerifyReport {
  ok: boolean;
  errors: VerifyIssue[];
  warnings: VerifyIssue[];
  manifest: PackageManifest | null;
  orderCount: number;
}
export interface VerifyOptions {
  /** sha256 of the whole ZIP as recorded in the archive index. */
  expectedSha256?: string;
  expectedPackageId?: string;
  /** Order ids the index says belong to the package (must match the manifest exactly). */
  expectedOrderIds?: string[];
}

const parseJson = (b: Buffer): any => JSON.parse(b.toString('utf8'));

/**
 * Full package verification. Read-only; safe to run any time. Checks, in order:
 *  1. whole-file sha256 against the index (when given);   2. ZIP structure and every entry CRC;
 *  3. manifest shape, package id, format version;          4. checksums.sha256 and manifest file list against the real files;
 *  5. every order file: sha256, internal consistency, relationships (items/payments/invoice/events belong to the order;
 *     products, variations, customer, platform, store, coupon and zone referenced by the order are present in the package),
 *     record counts and the core digest;
 *  6. the CSV views equal a regeneration from the order files;   7. order set equals the index (when given).
 * Money arithmetic that does not add up is reported as a WARNING (legacy data may legitimately differ), never an error.
 */
export function verifyPackage(zip: Buffer, opts: VerifyOptions = {}): VerifyReport {
  const errors: VerifyIssue[] = [];
  const warnings: VerifyIssue[] = [];
  const fail = (code: string, message: string, orderId?: string) => errors.push({ code, message, orderId });
  const warn = (code: string, message: string, orderId?: string) => warnings.push({ code, message, orderId });
  const done = (manifest: PackageManifest | null, orderCount = 0): VerifyReport => ({ ok: errors.length === 0, errors, warnings, manifest, orderCount });

  if (opts.expectedSha256 && sha256Hex(zip) !== opts.expectedSha256.toLowerCase()) {
    fail('PACKAGE_CHECKSUM', 'The package file does not match the checksum recorded in the archive index.');
    return done(null);
  }
  let files: Map<string, Buffer>;
  try {
    files = readZip(zip);
  } catch (e) {
    fail('ZIP_INVALID', e instanceof ZipError ? e.message : 'The package is not a readable ZIP file.');
    return done(null);
  }
  const manifestBuf = files.get('manifest.json');
  const sumsBuf = files.get('checksums.sha256');
  if (!manifestBuf || !sumsBuf) {
    fail('MANIFEST_MISSING', 'manifest.json or checksums.sha256 is missing.');
    return done(null);
  }
  let manifest: PackageManifest;
  try {
    manifest = parseJson(manifestBuf);
  } catch {
    fail('MANIFEST_INVALID', 'manifest.json is not valid JSON.');
    return done(null);
  }
  if (manifest.formatVersion !== PACKAGE_FORMAT_VERSION) fail('FORMAT_VERSION', `Unsupported package format version ${String(manifest.formatVersion)}.`);
  if (opts.expectedPackageId && manifest.packageId !== opts.expectedPackageId) fail('PACKAGE_ID', 'The package id inside the file does not match the archive index.');
  if (!Array.isArray(manifest.orders) || !Array.isArray(manifest.files)) {
    fail('MANIFEST_INVALID', 'manifest.json is incomplete.');
    return done(null);
  }
  if (sha256Hex(sumsBuf) !== manifest.checksumsSha256) fail('CHECKSUMS_FILE', 'checksums.sha256 does not match the manifest.');

  // 4. file list <-> real files <-> checksums.sha256
  const sums = new Map<string, string>();
  for (const line of sumsBuf.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!m) fail('CHECKSUMS_FILE', 'checksums.sha256 has a malformed line.');
    else sums.set(m[2], m[1]);
  }
  const payloadNames = [...files.keys()].filter((n) => n !== 'manifest.json' && n !== 'checksums.sha256' && n !== 'README.txt');
  const listed = new Map(manifest.files.map((f) => [f.name, f]));
  for (const n of payloadNames) {
    const buf = files.get(n)!;
    const h = sha256Hex(buf);
    if (!listed.has(n)) fail('FILE_UNLISTED', `File ${n} is in the package but not in the manifest.`);
    else if (listed.get(n)!.sha256 !== h || listed.get(n)!.bytes !== buf.length) fail('FILE_CHECKSUM', `File ${n} does not match the manifest checksum.`);
    if (sums.get(n) !== h) fail('FILE_CHECKSUM', `File ${n} does not match checksums.sha256.`);
  }
  for (const n of listed.keys()) if (!files.has(n)) fail('FILE_MISSING', `File ${n} is listed in the manifest but missing from the package.`);
  for (const n of sums.keys()) if (!files.has(n)) fail('FILE_MISSING', `File ${n} is listed in checksums.sha256 but missing from the package.`);

  // 5. orders
  const bundles: OrderBundle[] = [];
  const seen = new Set<string>();
  const totals = { items: 0, payments: 0, events: 0, invoices: 0, orderTotalCents: 0 };
  for (const e of manifest.orders) {
    if (seen.has(e.orderId)) {
      fail('ORDER_DUPLICATE', `Order ${e.orderNumber} is listed twice in the manifest.`, e.orderId);
      continue;
    }
    seen.add(e.orderId);
    const buf = files.get(e.file);
    if (!buf) {
      fail('FILE_MISSING', `Order file ${e.file} is missing.`, e.orderId);
      continue;
    }
    if (e.file !== orderFileName(e.orderId)) fail('FILE_NAME', `Order ${e.orderNumber} points at an unexpected file name.`, e.orderId);
    if (sha256Hex(buf) !== e.sha256) fail('ORDER_CHECKSUM', `Order ${e.orderNumber}: file checksum does not match the manifest.`, e.orderId);
    let b: any;
    try {
      b = parseJson(buf);
    } catch {
      fail('ORDER_INVALID', `Order ${e.orderNumber}: file is not valid JSON.`, e.orderId);
      continue;
    }
    verifyOrderBundle(b, e, manifest.packageId, fail, warn);
    if (b?.order) {
      bundles.push(b as OrderBundle);
      totals.items += e.counts.items;
      totals.payments += e.counts.payments;
      totals.events += e.counts.events;
      totals.invoices += e.counts.invoice;
      totals.orderTotalCents += toCents(e.total) ?? 0;
    }
  }
  const payloadOrderFiles = payloadNames.filter((n) => n.startsWith('orders/'));
  if (payloadOrderFiles.length !== manifest.orders.length) fail('ORDER_COUNT', 'The number of order files does not match the manifest.');
  if (manifest.orderCount !== manifest.orders.length) fail('ORDER_COUNT', 'manifest.orderCount does not match the order list.');
  for (const k of Object.keys(totals) as (keyof typeof totals)[]) {
    if (manifest.totals?.[k] !== totals[k]) fail('TOTALS', `Manifest total "${k}" does not match the order files.`);
  }

  // 6. CSV views
  if (errors.length === 0) {
    const ordered = [...bundles].sort((a, b) => String(a.order.orderNumber).localeCompare(String(b.order.orderNumber)) || String(a.order.id).localeCompare(String(b.order.id)));
    const csv = buildCsvViews(ordered);
    const eq = (name: string, text: string) => {
      if (files.get(name)?.toString('utf8') !== text) fail('CSV_MISMATCH', `${name} does not match the order data.`);
    };
    eq(ORDERS_CSV, csv.orders);
    eq(ITEMS_CSV, csv.items);
    eq(PAYMENTS_CSV, csv.payments);
  }

  // 7. index
  if (opts.expectedOrderIds) {
    const a = [...opts.expectedOrderIds].sort().join('|');
    const b = manifest.orders.map((o) => o.orderId).sort().join('|');
    if (a !== b) fail('INDEX_MISMATCH', 'The orders inside the package do not match the archive index.');
  }
  return done(manifest, manifest.orders.length);
}

function verifyOrderBundle(
  b: any,
  e: ManifestOrderEntry,
  packageId: string,
  fail: (c: string, m: string, id?: string) => void,
  warn: (c: string, m: string, id?: string) => void,
) {
  const id = e.orderId;
  const tag = `Order ${e.orderNumber}`;
  if (!b || typeof b !== 'object' || !b.order || typeof b.order !== 'object') return fail('ORDER_INVALID', `${tag}: no order record.`, id);
  for (const k of ['items', 'payments', 'events', 'productRefs', 'variationRefs', 'stockLedger', 'reviews', 'auditLogs']) {
    if (!Array.isArray(b[k])) return fail('ORDER_INVALID', `${tag}: "${k}" is missing.`, id);
  }
  if (b.packageId !== packageId) fail('PACKAGE_ID', `${tag}: belongs to a different package.`, id);
  if (b.orderId !== id || b.order.id !== id) fail('ORDER_ID', `${tag}: order id does not match the manifest.`, id);
  if (String(b.order.orderNumber) !== e.orderNumber) fail('ORDER_NUMBER', `${tag}: order number does not match the manifest.`, id);

  const owned = (list: Rec[], label: string, key = 'orderId') => {
    const ids = new Set<string>();
    for (const r of list) {
      if (r?.[key] !== id) fail('RELATION', `${tag}: a ${label} row does not belong to this order.`, id);
      if (r?.id !== undefined) {
        if (ids.has(r.id)) fail('RELATION', `${tag}: duplicate ${label} id.`, id);
        ids.add(r.id);
      }
    }
  };
  owned(b.items, 'item');
  owned(b.payments, 'payment');
  owned(b.events, 'history event');
  owned(b.stockLedger, 'stock ledger', 'refOrderId');
  if (b.invoice && b.invoice.orderId !== id) fail('RELATION', `${tag}: the invoice does not belong to this order.`, id);

  const productIds = new Set(b.productRefs.map((p: Rec) => p.id));
  const variationIds = new Set(b.variationRefs.map((v: Rec) => v.id));
  for (const it of b.items) {
    if (!productIds.has(it.productId)) fail('RELATION', `${tag}: item references product ${String(it.productId)} that is not in the package.`, id);
    if (it.productVariationId && !variationIds.has(it.productVariationId)) fail('RELATION', `${tag}: item references a variation that is not in the package.`, id);
  }
  const ref = (fk: string, obj: Rec | null, label: string) => {
    const v = b.order[fk];
    if (v && (!obj || obj.id !== v)) fail('RELATION', `${tag}: ${label} ${String(v)} is referenced but not in the package.`, id);
  };
  ref('customerId', b.customer, 'customer');
  ref('platformId', b.platform, 'platform');
  ref('storeId', b.store, 'store');
  ref('couponId', b.coupon, 'coupon');
  ref('deliveryZoneId', b.deliveryZone, 'delivery zone');

  const counts = { items: b.items.length, payments: b.payments.length, events: b.events.length, invoice: b.invoice ? 1 : 0 };
  for (const k of Object.keys(counts) as (keyof typeof counts)[]) {
    if (e.counts?.[k] !== counts[k]) fail('COUNT', `${tag}: ${k} count does not match the manifest.`, id);
  }
  if (coreDigest(b) !== e.coreSha256) fail('CORE_DIGEST', `${tag}: order data does not match its recorded digest.`, id);
  if (String(b.order.total) !== e.total || String(b.order.status) !== e.status) fail('ORDER_SUMMARY', `${tag}: status or total does not match the manifest.`, id);

  // money sanity: warnings only
  const sub = toCents(b.order.subtotal);
  const itemSum = b.items.reduce((s: number, it: Rec) => s + (toCents(it.lineTotal) ?? 0), 0);
  if (b.items.length > 0 && sub !== null && sub !== itemSum) warn('MONEY_ITEMS', `${tag}: item lines add up to a different amount than the subtotal.`, id);
  const t = toCents(b.order.total);
  const calc = (sub ?? 0) - (toCents(b.order.discountAmount) ?? 0) + (toCents(b.order.deliveryCharge) ?? 0) + (toCents(b.order.platformFee) ?? 0);
  if (t !== null && sub !== null && t !== calc) warn('MONEY_TOTAL', `${tag}: total differs from subtotal - discount + delivery + platform fee.`, id);
}

/** Reads the verified order bundles of a package (call after verifyPackage reported ok). */
export function readPackageBundles(zip: Buffer): { manifest: PackageManifest; bundles: Map<string, { entry: ManifestOrderEntry; bundle: OrderBundle }> } {
  const files = readZip(zip);
  const manifest: PackageManifest = parseJson(files.get('manifest.json')!);
  const bundles = new Map<string, { entry: ManifestOrderEntry; bundle: OrderBundle }>();
  for (const entry of manifest.orders) {
    bundles.set(entry.orderId, { entry, bundle: parseJson(files.get(entry.file)!) });
  }
  return { manifest, bundles };
}

/** One of the spreadsheet views of a package, for the CSV download. */
export function readPackageCsv(zip: Buffer, which: 'orders' | 'items' | 'payments'): Buffer {
  const name = which === 'orders' ? ORDERS_CSV : which === 'items' ? ITEMS_CSV : PAYMENTS_CSV;
  const f = readZip(zip).get(name);
  if (!f) throw new ZipError(`${name} is missing from the package`);
  return f;
}
