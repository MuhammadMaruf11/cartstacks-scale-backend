/* eslint-disable @typescript-eslint/no-explicit-any */
// Test support for the CSV archive: a deterministic dataset generator and an in-memory READ-ONLY store with the same selection
// semantics as the Prisma store. Not imported by production code.
import { CsvArchiveError } from './csv-archive.engine';
import type { ArchiveSelection, ChunkRows, CsvArchiveStore, Cursor, SelectionSummary, SnapshotReader } from './csv-archive.engine';
import { ARCHIVE_TABLES, CHILD_TABLES } from './csv-archive.tables';

export const uid = (n: number, prefix = 0) => `${String(prefix).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;

export interface Dataset {
  orders: any[]; order_items: any[]; payments: any[]; invoices: any[]; order_events: any[]; stock_ledger: any[]; invoice_deliveries: any[]; order_print_logs: any[];
  platforms: any[]; products: any[]; variations: any[];
  stores: any[]; coupons: any[]; delivery_zones: any[]; campaigns: any[]; inventory: any[];
}

const blank = (cols: { name: string }[]) => Object.fromEntries(cols.map((c) => [c.name, null]));
const decimalLike = (v: string) => ({ toFixed: (n: number) => Number(v).toFixed(n), toString: () => v }); // behaves like Prisma.Decimal

export const BANGLA = 'রহিম উদ্দিন, ঢাকা "মিরপুর"\nবাড়ি ১২';

/** `n` orders, two days apart? No: one minute apart from 2026-01-01T00:00:00Z, so ranges are easy to reason about. */
export function buildDataset(n: number, opts: { products?: number } = {}): Dataset {
  const ds: Dataset = { orders: [], order_items: [], payments: [], invoices: [], order_events: [], stock_ledger: [], invoice_deliveries: [], order_print_logs: [], platforms: [], products: [], variations: [], stores: [], coupons: [], delivery_zones: [], campaigns: [], inventory: [] };
  const nProducts = opts.products ?? 5;
  ds.platforms.push({ id: 'plat-1', key: 'website', name: 'Website', type: 'WEBSITE', isSystem: true, isActive: true, createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z') });
  ds.stores.push({ id: uid(1, 9), name: 'Main Shop', slug: 'main-shop' });
  ds.coupons.push({ id: uid(1, 15), code: 'WELCOME10', discountType: 'PERCENT', discountValue: decimalLike('10.00'), discountScope: 'PRODUCT' });
  ds.delivery_zones.push({ id: uid(1, 16), zoneName: 'Dhaka City', division: 'Dhaka', district: 'Dhaka', isDhaka: true });
  ds.campaigns.push({ id: uid(1, 17), name: 'Eid Sale', startsAt: new Date('2026-01-01T00:00:00Z'), endsAt: new Date('2026-02-01T00:00:00Z') });
  // unrelated records that must NEVER be exported
  ds.stores.push({ id: uid(2, 9), name: 'Other Shop', slug: 'other-shop' });
  ds.coupons.push({ id: uid(2, 15), code: 'UNUSED', discountType: 'FIXED', discountValue: decimalLike('5.00'), discountScope: 'PRODUCT' });
  ds.delivery_zones.push({ id: uid(2, 16), zoneName: 'Unused Zone', division: null, district: null, isDhaka: false });
  ds.campaigns.push({ id: uid(2, 17), name: 'Old Campaign', startsAt: new Date('2025-01-01T00:00:00Z'), endsAt: new Date('2025-02-01T00:00:00Z') });
  ds.inventory.push({ id: uid(1, 11), productVariationId: uid(1, 2) });
  for (let p = 1; p <= nProducts; p++) {
    ds.products.push({ id: uid(p, 1), name: `Product ${p} — আতর`, slug: `product-${p}`, sku: p % 2 ? `SKU-${p}` : null });
    ds.variations.push({ id: uid(p, 2), productId: uid(p, 1), sku: `VAR-${p}` });
  }
  for (let i = 1; i <= n; i++) {
    const created = new Date(Date.UTC(2026, 0, 1, 0, i - 1, 0));
    const id = uid(i);
    const o = blank(ARCHIVE_TABLES[0].columns) as any;
    Object.assign(o, {
      id, orderNumber: `ORD-${String(i).padStart(6, '0')}`, storeId: uid(1, 9), orderNumberSource: 'SYSTEM', status: i % 7 === 0 ? 'CANCELLED' : 'COMPLETED', paymentStatus: 'PAID',
      customerName: i % 5 === 0 ? BANGLA : i % 11 === 0 ? '=HYPERLINK("http://evil.example","x")' : `Customer ${i}`,
      customerPhone: i % 3 === 0 ? '+8801711111111' : '01711111111', customerEmail: `c${i}@example.com`, shippingAddress: i % 4 === 0 ? 'House 1, Road 2\r\nDhaka' : 'House 1, Road 2',
      subtotal: decimalLike('100.00'), discountAmount: decimalLike('0'), deliveryCharge: 60, platformFee: decimalLike('0.00'), total: decimalLike('160.00'), customerId: uid(i % 50, 8), couponId: i % 2 ? uid(1, 15) : null, deliveryZoneId: i % 3 ? uid(1, 16) : null,
      createdAt: created, updatedAt: created, creationChannel: 'WEBSITE', platformId: 'plat-1', shippingAddressSnapshot: { b: 2, a: [1, { z: 1, y: 'সুন্দর' }] }, deliveryWeightKgSnapshot: decimalLike('1.5'),
      deletedAt: null, offloadedAt: null, offloadPackageId: null,
    });
    ds.orders.push(o);
    for (let k = 0; k < 2; k++) {
      const it = blank(ARCHIVE_TABLES[1].columns) as any;
      const p = ((i + k) % nProducts) + 1;
      Object.assign(it, { id: uid(i * 10 + k, 3), orderId: id, productId: uid(p, 1), productVariationId: k ? uid(p, 2) : null, productNameSnapshot: `Product ${p} — আতর`, skuSnapshot: `SKU-${p}`, unitPrice: decimalLike('50.00'), quantity: 1, lineTotal: decimalLike('50.00'), weightSnapshot: 0.25, campaignId: k ? uid(1, 17) : null });
      ds.order_items.push(it);
    }
    const pay = blank(ARCHIVE_TABLES[2].columns) as any;
    Object.assign(pay, { id: uid(i, 4), orderId: id, gateway: 'COD', amount: decimalLike('160.00'), status: 'PAID', createdAt: created, reason: i % 10 === 0 ? '=cmd|calc' : null });
    ds.payments.push(pay);
    if (i % 10 === 0) ds.payments.push({ ...blank(ARCHIVE_TABLES[2].columns), id: uid(i, 5), orderId: id, gateway: 'COD', amount: decimalLike('-50.00'), status: 'REFUNDED', createdAt: created }); // a refund is a payment row
    ds.invoices.push({ ...blank(ARCHIVE_TABLES[3].columns), id: uid(i, 6), orderId: id, invoiceNumber: `INV-${i}`, snapshot: { total: '160.00', lines: [] }, createdAt: created });
    for (let e = 0; e < 2; e++) ds.order_events.push({ ...blank(ARCHIVE_TABLES[4].columns), id: uid(i * 10 + e, 7), orderId: id, orderNumberSnapshot: `ORD-${String(i).padStart(6, '0')}`, type: 'STATUS_CHANGED', note: e ? null : '', metadata: { e }, createdAt: created });
    ds.stock_ledger.push({ ...blank(ARCHIVE_TABLES[5].columns), id: uid(i, 10), inventoryId: uid(1, 11), type: 'SALE', quantity: -2, refOrderId: id, createdAt: created });
    if (i % 3 === 0) ds.invoice_deliveries.push({ ...blank(ARCHIVE_TABLES[6].columns), id: uid(i, 12), invoiceId: uid(i, 6), orderId: id, invoiceNumber: `INV-${i}`, orderNumber: `ORD-${String(i).padStart(6, '0')}`, channel: 'EMAIL', status: 'SENT', attempts: 1, createdAt: created, updatedAt: created });
    if (i % 4 === 0) ds.order_print_logs.push({ ...blank(ARCHIVE_TABLES[7].columns), id: uid(i, 13), batchId: uid(1, 14), documentType: 'INVOICE', orderId: id, orderNumber: `ORD-${String(i).padStart(6, '0')}`, printedAt: created });
  }
  return ds;
}

const cmp = (a: any, b: any) => (a < b ? -1 : a > b ? 1 : 0);
const inSelection = (o: any, sel: ArchiveSelection) => {
  if (sel.mode === 'SELECTED') return (sel.orderIds ?? []).includes(o.id);
  const t = o.createdAt.getTime();
  if (sel.createdFrom && t < Date.parse(`${sel.createdFrom}T00:00:00.000Z`)) return false;
  if (sel.createdTo && t >= Date.parse(`${sel.createdTo}T00:00:00.000Z`) + 86400000) return false;
  if (sel.status && o.status !== sel.status) return false;
  return true;
};

export interface FakeStoreOptions {
  failAtChunk?: number; chunkLog?: number[];
  /** called with the LIVE dataset while the snapshot is open (simulates the shop changing during the export) */
  mutate?: (ds: Dataset) => void; mutateAtChunk?: number;
  /** the snapshot cannot be kept (e.g. transaction timeout) */
  failSnapshot?: boolean;
}
const KEYS = ['orders', 'order_items', 'payments', 'invoices', 'order_events', 'stock_ledger', 'invoice_deliveries', 'order_print_logs', 'platforms', 'products', 'variations', 'stores', 'coupons', 'delivery_zones', 'campaigns', 'inventory'] as const;
/** A point-in-time copy: rows are copied, so later changes to the live dataset are invisible to the snapshot (like REPEATABLE READ). */
const freeze = (ds: Dataset): Dataset => Object.fromEntries(KEYS.map((k) => [k, (ds as any)[k].map((r: any) => ({ ...r }))])) as unknown as Dataset;

const REF_SOURCE: Record<string, keyof Dataset> = { platforms: 'platforms', stores: 'stores', coupons: 'coupons', delivery_zones: 'delivery_zones', campaigns: 'campaigns', inventory: 'inventory', variations: 'variations', products: 'products' };

export function makeFakeStore(ds: Dataset, opts: FakeStoreOptions = {}): CsvArchiveStore & { writes: number; snapshots: number; liveReads: number } {
  let chunkNo = 0;
  const self = {
    writes: 0, // this store has no way to write; the counter stays 0 and proves nothing mutates through the interface
    snapshots: 0,
    liveReads: 0, // reads that bypassed a snapshot: the interface offers none, so this stays 0
    snapshotDescription: 'in-memory point-in-time copy (test double, not a database)',
    async withSnapshot<T>(fn: (reader: SnapshotReader) => Promise<T>): Promise<T> {
      if (opts.failSnapshot) throw new CsvArchiveError('FAILED', 'The consistent database snapshot could not be held until the export finished (simulated).');
      self.snapshots++;
      const snap = freeze(ds);
      return fn(makeReader(snap));
    },
  };
  const makeReader = (snap: Dataset): SnapshotReader => {
    const eligible = (sel: ArchiveSelection) => snap.orders.filter((o) => inSelection(o, sel) && !o.deletedAt && !o.offloadedAt);
    return {
      async summarize(sel): Promise<SelectionSummary> {
        const base = snap.orders.filter((o) => inSelection(o, sel));
        const el = eligible(sel);
        const offloaded = base.filter((o) => !o.deletedAt && o.offloadedAt);
        const deleted = base.filter((o) => o.deletedAt);
        const ids = new Set(snap.orders.map((o) => o.id));
        const elIds = new Set(el.map((o) => o.id));
        return {
          eligibleOrders: el.length, excluded: { offloaded: offloaded.length, softDeleted: deleted.length },
          offloadedSample: offloaded.slice(0, 20).map((o) => o.id), deletedSample: deleted.slice(0, 20).map((o) => o.id),
          missingSelectedIds: sel.mode === 'SELECTED' ? (sel.orderIds ?? []).filter((i) => !ids.has(i)).slice(0, 20) : [],
          expectedCounts: { orders: el.length, order_items: snap.order_items.filter((r) => elIds.has(r.orderId)).length, payments: snap.payments.filter((r) => elIds.has(r.orderId)).length, invoices: snap.invoices.filter((r) => elIds.has(r.orderId)).length },
        };
      },
      async readChunk(sel, after: Cursor | null, size): Promise<ChunkRows> {
        chunkNo++;
        if (opts.failAtChunk && chunkNo === opts.failAtChunk) throw new Error('simulated database failure');
        if (opts.mutate && chunkNo === (opts.mutateAtChunk ?? 2)) opts.mutate(ds); // the LIVE data changes; the snapshot must not notice
        const sorted = eligible(sel).sort((a, b) => cmp(a.createdAt.getTime(), b.createdAt.getTime()) || cmp(a.id, b.id));
        const rest = after ? sorted.filter((o) => o.createdAt.getTime() > after.createdAt.getTime() || (o.createdAt.getTime() === after.createdAt.getTime() && o.id > after.id)) : sorted;
        const orders = rest.slice(0, size);
        opts.chunkLog?.push(orders.length);
        const ids = new Set(orders.map((o) => o.id));
        const children: Record<string, any[]> = {};
        for (const { def, orderColumn } of CHILD_TABLES) children[def.entity] = (snap as any)[def.entity].filter((r: any) => ids.has(r[orderColumn])).sort((a: any, b: any) => cmp(a.id, b.id));
        return { orders: orders.map((o) => ({ ...o })), children };
      },
      async readRefs(kind, ids) {
        const src = (snap as any)[REF_SOURCE[kind]] as any[];
        return src.filter((r) => ids.includes(r.id)).sort((a, b) => cmp(a.id, b.id));
      },
    };
  };
  return self;
}
