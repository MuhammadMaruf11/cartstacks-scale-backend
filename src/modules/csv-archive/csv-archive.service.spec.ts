/* eslint-disable @typescript-eslint/no-explicit-any */
// PHASE 09A — service-level behaviour: confirmation, audit, error mapping, download access. The store is the in-memory read-only
// store (csv-archive.testkit.ts); storage is a real temp directory. Run with Jest (npm test) or offline: npm run test:csv-archive-service
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CsvArchiveService, engineConfigFromEnv, safeSource } from './csv-archive.service';
import { CsvArchiveStorage } from './csv-archive.storage';
import { buildDataset, makeFakeStore, uid } from './csv-archive.testkit';

function make(n = 12, opts: { audit?: (e: any) => any; ds?: any } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'csvsvc-'));
  process.env.CSV_ARCHIVE_DIR = root;
  const audits: any[] = [];
  const auditLog = { record: async (e: any) => { if (opts.audit) await opts.audit(e); audits.push(e); } };
  const ds = opts.ds ?? buildDataset(n);
  const svc = new CsvArchiveService({} as any, auditLog as any);
  (svc as any).store = makeFakeStore(ds);
  return { svc, audits, root, ds, storage: new CsvArchiveStorage(root) };
}
const FILTER = { mode: 'FILTER', createdFrom: '2026-01-01', createdTo: '2026-01-31' };
const status = (e: any) => e?.getStatus?.();

describe('CsvArchiveService', () => {
  it('refuses to generate without the explicit confirmation, and validates the selection before anything else', async () => {
    const { svc, root } = make();
    await expect(svc.create({ selection: FILTER, confirm: false }, 'u1')).rejects.toThrow(/Confirm the archive/);
    await expect(svc.create({ selection: FILTER, confirm: undefined as any }, 'u1')).rejects.toThrow(/Confirm the archive/);
    await expect(svc.create({ selection: { mode: 'FILTER' }, confirm: true }, 'u1')).rejects.toThrow(/start date, an end date/);
    await expect(svc.create({ selection: { mode: 'FILTER', createdFrom: '2026-01-01', status: 'NOPE' }, confirm: true }, 'u1')).rejects.toThrow(/Unknown order status/);
    expect(readdirSync(root).filter((n) => /^\d{4}$/.test(n))).toEqual([]);
  });

  it('creates an archive, audits it without order data, and the archive is listable and readable', async () => {
    const { svc, audits } = make(12);
    const pv = await svc.preview(FILTER);
    expect(pv).toMatchObject({ orders: 12, canCreate: true, blockers: [] });
    const out = await svc.create({ selection: FILTER, confirm: true, expectedOrders: pv.orders }, 'admin-1');
    expect(out.code).toMatch(/^CSVA-\d{8}-[0-9A-F]{6}$/);
    expect(out.manifest.totals.orders).toBe(12);
    const a = audits.find((x) => x.action === 'csv_archive.create');
    expect(a).toMatchObject({ actorId: 'admin-1', module: 'csv-archive', entityId: out.code });
    expect(JSON.stringify(a)).not.toMatch(/Customer|@example\.com|01711111111|ORD-0/);
    const list = await svc.list(1, 20);
    expect(list.total).toBe(1);
    expect(list.items[0]).toMatchObject({ code: out.code, readable: true, verified: false, totals: { orders: 12 } });
    const m = await svc.get(out.code);
    expect(m.integrity.verified).toBe(false);
  });

  it('maps problems to clear HTTP errors, records failures, and never leaves a partial archive', async () => {
    const { svc, audits, root, ds } = make(8);
    ds.orders[1].offloadedAt = new Date();
    const sel = { mode: 'SELECTED', orderIds: [ds.orders[0].id, ds.orders[1].id] };
    const pv = await svc.preview(sel);
    expect(pv.canCreate).toBe(false);
    expect(pv.blockers[0].code).toBe('SELECTED_ORDER_OFFLOADED');
    let err: any;
    await svc.create({ selection: sel, confirm: true }, 'u1').catch((e) => (err = e));
    expect(status(err)).toBe(422);
    expect(err.response.issues[0].code).toBe('SELECTED_ORDER_OFFLOADED');
    await svc.create({ selection: FILTER, confirm: true, expectedOrders: 3 }, 'u1').catch((e) => (err = e));
    expect(status(err)).toBe(409);
    await svc.create({ selection: { mode: 'FILTER', createdFrom: '2031-01-01' }, confirm: true }, 'u1').catch((e) => (err = e));
    expect(status(err)).toBe(400);
    expect(audits.filter((a) => a.action === 'csv_archive.failed')).toHaveLength(3);
    expect(readdirSync(root).filter((n) => /^\d{4}$/.test(n))).toEqual([]);
    expect(JSON.stringify(audits)).not.toMatch(/Customer|@example\.com/);
  });

  it('an unexpected error becomes a generic 503 (no internals leak) and the source data is untouched', async () => {
    const { svc, ds } = make(8);
    const before = JSON.stringify(ds);
    (svc as any).store = makeFakeStore(ds, { failAtChunk: 1 });
    let err: any;
    await svc.create({ selection: FILTER, confirm: true }, 'u1').catch((e) => (err = e));
    expect(status(err)).toBe(503);
    expect(err.message).toMatch(/Nothing was stored and no order data was changed/);
    expect(err.message).not.toMatch(/simulated/);
    expect(JSON.stringify(ds)).toBe(before);
  });

  it('a second generation while one runs gets a 409 and is not audited as a failure', async () => {
    const { svc, audits, storage } = make(5);
    const release = await storage.acquireLock('CSVA-20261204-ABCDEF');
    let err: any;
    await svc.create({ selection: FILTER, confirm: true }, 'u1').catch((e) => (err = e));
    expect(status(err)).toBe(409);
    expect(audits.filter((a) => a.action === 'csv_archive.failed')).toHaveLength(0);
    await release();
  });

  it('download: only an existing archive with a valid code is served, and the download is audited first', async () => {
    const { svc, audits } = make(5);
    const out = await svc.create({ selection: FILTER, confirm: true }, 'admin-1');
    for (const bad of ['../../etc/passwd', 'CSVA-20261204-abcdef', '', 'CSVA-20261204-ABCDEF/x', 'x']) {
      let err: any;
      await svc.download(bad, 'u').catch((e) => (err = e));
      expect(status(err)).toBe(404);
      await svc.get(bad).catch((e) => (err = e));
      expect(status(err)).toBe(404);
    }
    let err: any;
    await svc.download('CSVA-20261204-ABCDEF', 'u').catch((e) => (err = e));
    expect(status(err)).toBe(404);
    expect(audits.filter((a) => a.action === 'csv_archive.download')).toHaveLength(0); // nothing served, nothing logged as served
    const d = await svc.download(out.code, 'admin-2');
    expect(d.fileName).toBe(`${out.code}.zip`);
    expect(d.bytes).toBeGreaterThan(100);
    (d.stream as any).destroy();
    expect(audits.find((a) => a.action === 'csv_archive.download')).toMatchObject({ actorId: 'admin-2', entityId: out.code });
  });

  it('a failing audit write never blocks the export or the download', async () => {
    const { svc } = make(5, { audit: async () => { throw new Error('audit down'); } });
    const out = await svc.create({ selection: FILTER, confirm: true }, 'u1');
    const d = await svc.download(out.code, 'u1');
    (d.stream as any).destroy();
    expect(out.manifest.totals.orders).toBe(5);
  });

  it('safeSource exposes only the environment label and the database NAME, never credentials or the host', () => {
    const s = safeSource({ NODE_ENV: 'production', DATABASE_URL: 'postgresql://fixture_user:fixture_password@db.example.invalid:5432/bikubuy_test?schema=public' } as any);
    expect(s).toEqual({ environment: 'production', database: 'bikubuy_test' });
    expect(JSON.stringify(s)).not.toMatch(/fixture_password|fixture_user|db\.example\.invalid/);
    expect(safeSource({ DATABASE_URL: 'not a url' } as any)).toEqual({ environment: null, database: null });
    expect(safeSource({ APP_ENV: 'staging', DATABASE_URL: 'postgresql://u:p@h/we ird;name' } as any).database).toBeNull();
  });

  it('engine limits come from the environment within safe bounds', () => {
    expect(engineConfigFromEnv({} as any)).toMatchObject({ maxOrders: 20000, chunkSize: 500 });
    expect(engineConfigFromEnv({ CSV_ARCHIVE_MAX_ORDERS: '5000', CSV_ARCHIVE_CHUNK_SIZE: '100' } as any)).toMatchObject({ maxOrders: 5000, chunkSize: 100 });
    expect(engineConfigFromEnv({ CSV_ARCHIVE_MAX_ORDERS: '99999999', CSV_ARCHIVE_CHUNK_SIZE: '1' } as any)).toMatchObject({ maxOrders: 100000, chunkSize: 500 });
    expect(engineConfigFromEnv({ CSV_ARCHIVE_MAX_ORDERS: 'abc' } as any).maxOrders).toBe(20000);
  });

  it('the order picker lists minimal order columns only and validates its filters', async () => {
    const { svc } = make(3);
    const rows = [{ id: uid(1), orderNumber: 'ORD-1', status: 'COMPLETED', paymentStatus: 'PAID', total: 160, createdAt: new Date('2026-01-01'), offloadedAt: null, customerName: 'SECRET', customerPhone: 'SECRET' }];
    (svc as any).prisma = { order: { findMany: async () => rows, count: async () => 1 } };
    const out = await svc.listOrders({ status: 'COMPLETED', createdFrom: '2026-01-01' });
    expect(Object.keys(out.items[0]).sort()).toEqual(['createdAt', 'id', 'offloaded', 'orderNumber', 'paymentStatus', 'status', 'total']);
    expect(JSON.stringify(out)).not.toMatch(/SECRET/);
    await expect(svc.listOrders({ status: 'NOPE' })).rejects.toThrow(/Unknown order status/);
    await expect(svc.listOrders({ createdFrom: '2026-02-31' })).rejects.toThrow(/real date/);
  });
});
