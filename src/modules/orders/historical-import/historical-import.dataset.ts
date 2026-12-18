/**
 * PHASE 08A — parses an uploaded legacy export into self-contained per-order "slices".
 *
 * Accepted shapes (UTF-8 JSON or NDJSON):
 *   1. a bundle  { orders: [...], orderItems?: [...], customers?: [...], addresses?: [...], products?: [...],
 *                  variations?: [...], payments?: [...], shipments?: [...] }       (one array per legacy table)
 *   2. a bare array of orders (items / payments / shipment may be nested inside each order)
 *   3. NDJSON: one order object per line
 *
 * A slice carries everything one order needs (its items, the customer / address / product rows it references, its payments and
 * shipments), so a stored preview row can be imported or retried later WITHOUT the original file.
 *
 * PURE: no Nest / Prisma imports.
 */
import { createHash } from 'node:crypto';
import { DEFAULT_FIELD_ALIASES, historicalLimits } from './historical-import.options';
import type { HistoricalImportOptions, HistoricalLimits, TableName } from './historical-import.options';

export class HistoricalDatasetError extends Error {}

export type LegacyRecord = Record<string, unknown>;

export interface LegacySlice {
  order: LegacyRecord;
  items: LegacyRecord[];
  customer: LegacyRecord | null;
  address: LegacyRecord | null;
  products: Record<string, LegacyRecord>;
  variations: Record<string, LegacyRecord>;
  payments: LegacyRecord[];
  shipments: LegacyRecord[];
  /** Which reference tables the upload contained: a missing row in a SUPPLIED table means "deleted in the legacy system". */
  tables: { customers: boolean; addresses: boolean; products: boolean; variations: boolean };
}

export interface ParsedDataset {
  fileHash: string;
  slices: LegacySlice[];
  /** Tables that were present in the upload (used to tell "deleted customer" from "no customer table supplied"). */
  tablesPresent: TableName[];
}

const TABLE_KEYS: Record<TableName, string[]> = {
  orders: ['orders'],
  items: ['orderItems', 'order_items', 'items', 'lineItems', 'line_items'],
  customers: ['customers', 'users'],
  addresses: ['addresses'],
  products: ['products'],
  variations: ['variations', 'variants', 'productVariations', 'product_variations'],
  payments: ['payments'],
  shipments: ['shipments', 'shippings'],
};

const isPlain = (v: unknown): v is LegacyRecord => !!v && typeof v === 'object' && !Array.isArray(v);

/** Case-insensitive, dotted-path lookup. First non-empty candidate wins. Own properties only (no prototype access). */
export function pickField(obj: LegacyRecord | null | undefined, candidates: readonly string[]): unknown {
  if (!obj) return undefined;
  for (const cand of candidates) {
    const v = readPath(obj, cand);
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v.trim() === '') continue;
    return v;
  }
  return undefined;
}

function readPath(obj: LegacyRecord, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (!isPlain(cur)) return undefined;
    const key = Object.keys(cur).find((k) => k === part) ?? Object.keys(cur).find((k) => k.toLowerCase() === part.toLowerCase());
    if (key === undefined) return undefined;
    cur = cur[key];
  }
  return cur;
}

export function fieldCandidates(options: Pick<HistoricalImportOptions, 'fields'>, table: TableName, logical: string): string[] {
  const override = options.fields[table]?.[logical];
  return override ? [override] : DEFAULT_FIELD_ALIASES[table][logical] ?? [];
}

export function getField(obj: LegacyRecord | null | undefined, options: Pick<HistoricalImportOptions, 'fields'>, table: TableName, logical: string): unknown {
  return pickField(obj, fieldCandidates(options, table, logical));
}

/** Scalar id as a trimmed string, or null. Objects / arrays / booleans are never ids. */
export function idString(v: unknown): string | null {
  if (typeof v === 'string') return v.trim() === '' ? null : v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function rowsOf(bundle: LegacyRecord, table: TableName): { present: boolean; rows: LegacyRecord[] } {
  for (const key of TABLE_KEYS[table]) {
    const k = Object.keys(bundle).find((x) => x.toLowerCase() === key.toLowerCase());
    if (k === undefined) continue;
    const v = bundle[k];
    if (!Array.isArray(v)) throw new HistoricalDatasetError(`"${k}" must be an array`);
    if (v.some((r) => !isPlain(r))) throw new HistoricalDatasetError(`"${k}" must contain only objects`);
    return { present: true, rows: v as LegacyRecord[] };
  }
  return { present: false, rows: [] };
}

function parseJsonText(text: string, maxOrders: number): LegacyRecord {
  const trimmed = text.replace(/^﻿/, '').trim();
  if (!trimmed) throw new HistoricalDatasetError('The file is empty');
  if (trimmed[0] === '[') {
    let arr: unknown;
    try { arr = JSON.parse(trimmed); } catch { throw new HistoricalDatasetError('The file is not valid JSON'); }
    if (!Array.isArray(arr)) throw new HistoricalDatasetError('Expected a JSON array of orders');
    return { orders: arr };
  }
  if (trimmed[0] === '{') {
    // a bundle is ONE JSON object; NDJSON is many. Try the single object first.
    try {
      const obj: unknown = JSON.parse(trimmed);
      if (!isPlain(obj)) throw new Error('not an object');
      const hasOrders = Object.keys(obj).some((k) => TABLE_KEYS.orders.includes(k.toLowerCase()));
      if (hasOrders) return obj;
      // a single order object on its own is accepted as a one-row NDJSON
      return { orders: [obj] };
    } catch {
      const lines = trimmed.split(/\r?\n/).filter((l) => l.trim() !== '');
      const orders: unknown[] = [];
      for (let i = 0; i < lines.length; i++) {
        try { orders.push(JSON.parse(lines[i])); } catch { throw new HistoricalDatasetError(`Line ${i + 1} is not valid JSON`); }
        if (orders.length > maxOrders) break; // the caller then rejects the count; never parse an unbounded NDJSON
      }
      return { orders };
    }
  }
  throw new HistoricalDatasetError('The file must be a JSON bundle, a JSON array of orders, or NDJSON');
}

export function parseHistoricalDataset(buf: Buffer | undefined, options: HistoricalImportOptions, limits: HistoricalLimits = historicalLimits()): ParsedDataset {
  if (!buf || buf.length === 0) throw new HistoricalDatasetError('No file uploaded, or the file is empty');
  if (buf.length > limits.maxBytes) throw new HistoricalDatasetError(`The file is larger than ${Math.round((limits.maxBytes / (1024 * 1024)) * 10) / 10} MB. Split it and upload in parts`);
  const bundle = parseJsonText(buf.toString('utf8'), limits.maxOrders);
  const orders = rowsOf(bundle, 'orders');
  if (!orders.present || orders.rows.length === 0) throw new HistoricalDatasetError('The file contains no orders');
  if (orders.rows.length > limits.maxOrders) {
    throw new HistoricalDatasetError(`The file has more than ${limits.maxOrders} orders; the limit is ${limits.maxOrders} per upload. Split it and upload in parts`);
  }
  const tables = {} as Record<Exclude<TableName, 'orders'>, { present: boolean; rows: LegacyRecord[] }>;
  const tablesPresent: TableName[] = ['orders'];
  for (const t of ['items', 'customers', 'addresses', 'products', 'variations', 'payments', 'shipments'] as const) {
    tables[t] = rowsOf(bundle, t);
    if (tables[t].present) tablesPresent.push(t);
  }

  const totalRecords = tablesPresent.reduce((n, t) => n + (t === 'orders' ? orders.rows.length : tables[t as Exclude<TableName, 'orders'>].rows.length), 0);
  if (totalRecords > limits.maxRecords) {
    throw new HistoricalDatasetError(`The file has ${totalRecords} records across all tables; the limit is ${limits.maxRecords} per upload. Split it and upload in parts`);
  }

  const byId = (rows: LegacyRecord[], table: TableName, logical: string) => {
    const m = new Map<string, LegacyRecord>();
    for (const r of rows) {
      const id = idString(getField(r, options, table, logical));
      if (id !== null && !m.has(id)) m.set(id, r);
    }
    return m;
  };
  const groupBy = (rows: LegacyRecord[], table: TableName, logical: string) => {
    const m = new Map<string, LegacyRecord[]>();
    for (const r of rows) {
      const id = idString(getField(r, options, table, logical));
      if (id === null) continue;
      (m.get(id) ?? m.set(id, []).get(id)!).push(r);
    }
    return m;
  };
  const customers = byId(tables.customers.rows, 'customers', 'id');
  const addresses = byId(tables.addresses.rows, 'addresses', 'id');
  const products = byId(tables.products.rows, 'products', 'id');
  const variations = byId(tables.variations.rows, 'variations', 'id');
  const itemsByOrder = groupBy(tables.items.rows, 'items', 'orderId');
  const paymentsByOrder = groupBy(tables.payments.rows, 'payments', 'orderId');
  const shipmentsByOrder = groupBy(tables.shipments.rows, 'shipments', 'orderId');

  const nested = (order: LegacyRecord, keys: string[]): LegacyRecord[] => {
    for (const k of keys) {
      const v = readPath(order, k);
      if (Array.isArray(v)) return v.filter(isPlain);
      if (isPlain(v)) return [v];
    }
    return [];
  };

  const slices: LegacySlice[] = orders.rows.map((order) => {
    const orderId = idString(getField(order, options, 'orders', 'id'));
    const nestedItems = nested(order, ['items', 'line_items', 'lineItems', 'order_items']);
    const items = nestedItems.length ? nestedItems : orderId ? itemsByOrder.get(orderId) ?? [] : [];
    const nestedPayments = nested(order, ['payments', 'transactions']);
    const payments = nestedPayments.length ? nestedPayments : orderId ? paymentsByOrder.get(orderId) ?? [] : [];
    const nestedShipments = nested(order, ['shipments', 'shipment', 'shipping_info', 'tracking']);
    const shipments = nestedShipments.length ? nestedShipments : orderId ? shipmentsByOrder.get(orderId) ?? [] : [];

    const customerId = idString(getField(order, options, 'orders', 'customerId'));
    const embeddedCustomer = readPath(order, 'customer');
    const customer = customerId !== null && customers.has(customerId) ? customers.get(customerId)! : isPlain(embeddedCustomer) ? embeddedCustomer : null;
    const addressId = idString(getField(order, options, 'orders', 'shippingAddressId'));
    const address = addressId !== null && addresses.has(addressId) ? addresses.get(addressId)! : null;

    const slicedProducts: Record<string, LegacyRecord> = {};
    const slicedVariations: Record<string, LegacyRecord> = {};
    for (const it of items) {
      const pid = idString(getField(it, options, 'items', 'productId'));
      if (pid !== null && products.has(pid)) slicedProducts[pid] = products.get(pid)!;
      const vid = idString(getField(it, options, 'items', 'variationId'));
      if (vid !== null && variations.has(vid)) slicedVariations[vid] = variations.get(vid)!;
    }
    return { order, items, customer, address, products: slicedProducts, variations: slicedVariations, payments, shipments,
      tables: { customers: tables.customers.present, addresses: tables.addresses.present, products: tables.products.present, variations: tables.variations.present } };
  });

  return { fileHash: createHash('sha256').update(buf).digest('hex'), slices, tablesPresent };
}
