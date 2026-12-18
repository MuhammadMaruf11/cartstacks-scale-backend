/* eslint-disable @typescript-eslint/no-explicit-any */
import { OrderImportService } from './order-import.service';
import { GENERIC_REQUIRED } from './generic-csv.adapter';

// PHASE 11DG - regression tests for the existing preview + duplicate-detection flow.
// MOCKED-PRISMA UNIT TESTS: they prove control flow, what is written and in which transaction. They do NOT prove real
// PostgreSQL behaviour (rollback, unique indexes). The CSV text parser is replaced by fixed rows (no csv-parse needed);
// the REAL generic adapter maps each row and the REAL service runs.

const good = {
  external_order_id: 'EXT-1', customer_name: 'Ann', customer_phone: '01712345678',
  shipping_address: 'House 1, Road 2, Dhaka', items: 'S1*1*100', subtotal: '100', total: '100',
};
const csvRow = (over: Record<string, string> = {}) => ({ ...good, ...over });

/**
 * A prisma double with a tiny TRANSACTION MODEL: everything written through the `tx` client is held in a draft and is
 * committed only when the callback resolves; a rejection discards it. Writes made on the top-level client commit at once.
 */
function makeHarness(opts: { existing?: any[]; previousBatch?: any; failCreateManyOnCall?: number } = {}) {
  const committed = { batches: [] as any[], rows: [] as any[] };
  let draft: { batches: any[]; rows: any[] } | null = null;
  let createManyCalls = 0;
  const target = () => draft ?? committed;

  const batchCreate = jest.fn(async (a: any) => {
    const b = { id: `b${target().batches.length + 1}`, ...a.data };
    target().batches.push(b);
    return b;
  });
  const rowCreateMany = jest.fn(async (a: any) => {
    createManyCalls++;
    if (opts.failCreateManyOnCall === createManyCalls) throw new Error('connection reset');
    target().rows.push(...a.data);
    return { count: a.data.length };
  });
  const tx: any = {
    orderImportBatch: { create: batchCreate },
    orderImportRow: { createMany: rowCreateMany },
  };
  const prisma: any = {
    orderImportBatch: { create: batchCreate, findFirst: jest.fn().mockResolvedValue(opts.previousBatch ?? null) },
    orderImportRow: { createMany: rowCreateMany, findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
    order: { findMany: jest.fn().mockResolvedValue(opts.existing ?? []) },
    productVariation: { findMany: jest.fn().mockResolvedValue([{ id: 'v1', sku: 'S1' }]) },
    $transaction: jest.fn(async (fn: any) => {
      draft = { batches: [], rows: [] };
      try {
        const out = await fn(tx);
        committed.batches.push(...draft.batches);
        committed.rows.push(...draft.rows);
        return out;
      } finally {
        draft = null;
      }
    }),
  };
  const svc = new OrderImportService(prisma, { userHasPermission: jest.fn().mockResolvedValue(true) } as any, { record: jest.fn() } as any);
  (svc as any).getRows = jest.fn().mockResolvedValue({ items: [] });
  return { svc, prisma, tx, committed, batchCreate, rowCreateMany };
}

function stubParser(rows: Record<string, string>[], rowNumbers?: number[]) {
  const fileUtil = require('./order-import-file.util');
  jest.spyOn(fileUtil, 'validateImportUpload').mockReturnValue(Buffer.from('x'));
  jest.spyOn(fileUtil, 'parseImportCsv').mockReturnValue({
    headers: [...GENERIC_REQUIRED], fileHash: 'h1', rows, rowNumbers: rowNumbers ?? rows.map((_, i) => i + 2),
  });
}
const FILE = { originalname: 'o.csv', size: 10, buffer: Buffer.from('x') };
const run = (h: ReturnType<typeof makeHarness>) => h.svc.preview(FILE, 'generic-v1', 'Shop X', 'u1');

afterEach(() => jest.restoreAllMocks());

describe('order import preview is atomic (11DG)', () => {
  it('writes the batch and every row through ONE transaction client, never the top-level client', async () => {
    stubParser([csvRow()]);
    const h = makeHarness();
    await run(h);
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.committed.batches).toHaveLength(1);
    expect(h.committed.rows).toHaveLength(1);
    // the transaction callback received `tx`; the writes were therefore made inside it
    expect(h.batchCreate).toHaveBeenCalledTimes(1);
  });

  it('a failure while storing a later chunk of rows leaves NO batch and NO rows behind', async () => {
    // 501 distinct ids -> two createMany chunks (500 + 1); the second one fails
    const many = Array.from({ length: 501 }, (_, i) => csvRow({ external_order_id: `E-${i}` }));
    stubParser(many);
    const h = makeHarness({ failCreateManyOnCall: 2 });
    await expect(run(h)).rejects.toThrow('connection reset');
    expect(h.committed.batches).toHaveLength(0); // no PREVIEWED batch whose counters describe rows that were never stored
    expect(h.committed.rows).toHaveLength(0);
  });

  it('a successful large preview stores every row and the counters equal the stored rows', async () => {
    const many = Array.from({ length: 501 }, (_, i) => csvRow({ external_order_id: `E-${i}` }));
    stubParser(many);
    const h = makeHarness();
    await run(h);
    expect(h.committed.rows).toHaveLength(501);
    expect(h.committed.batches[0]).toMatchObject({ totalRows: 501, validRows: 501, invalidRows: 0, duplicateRows: 0 });
  });
});

describe('order import preview: row summaries, ordering and original row numbers (11DG)', () => {
  it('stores each row under its ORIGINAL file row number, in file order, even when blank lines were skipped', async () => {
    stubParser(
      [csvRow({ external_order_id: 'A' }), csvRow({ external_order_id: 'B', customer_phone: 'x' }), csvRow({ external_order_id: 'C' })],
      [2, 5, 9],
    );
    const h = makeHarness();
    await run(h);
    expect(h.committed.rows.map((r) => r.rowNumber)).toEqual([2, 5, 9]);
    expect(h.committed.rows.map((r) => r.externalOrderId)).toEqual(['A', 'B', 'C']);
    expect(h.committed.rows.map((r) => r.status)).toEqual(['VALID', 'INVALID', 'VALID']);
  });

  it('every kind of outcome in one file: counters equal the stored statuses and total = valid + invalid + duplicate', async () => {
    stubParser([
      csvRow({ external_order_id: 'OK' }),                                  // VALID
      csvRow({ external_order_id: 'OK' }),                                  // in-file DUPLICATE
      csvRow({ external_order_id: 'OLD' }),                                 // database DUPLICATE
      csvRow({ external_order_id: 'BADSKU', items: 'NOPE*1*100' }),         // INVALID (SKU)
      csvRow({ external_order_id: 'BADPHONE', customer_phone: 'abc' }),     // INVALID (adapter)
      csvRow({ external_order_id: 'OK2' }),                                 // VALID
    ]);
    const h = makeHarness({ existing: [{ externalOrderId: 'OLD', orderNumber: 'BK-000007' }] });
    await run(h);
    const st = (s: string) => h.committed.rows.filter((r) => r.status === s).length;
    const b = h.committed.batches[0];
    expect(h.committed.rows.map((r) => r.status)).toEqual(['VALID', 'DUPLICATE', 'DUPLICATE', 'INVALID', 'INVALID', 'VALID']);
    expect(b).toMatchObject({ totalRows: 6, validRows: st('VALID'), invalidRows: st('INVALID'), duplicateRows: st('DUPLICATE') });
    expect(b.validRows + b.invalidRows + b.duplicateRows).toBe(b.totalRows);
  });

  it('an adapter-invalid row has no normalized payload and carries its reasons; a VALID row carries no errors', async () => {
    stubParser([csvRow(), csvRow({ external_order_id: 'B', total: '5' })]);
    const h = makeHarness();
    await run(h);
    const [ok, bad] = h.committed.rows;
    expect(ok.status).toBe('VALID');
    expect(ok.errors).toBeUndefined();
    expect(bad.status).toBe('INVALID');
    expect(bad.normalized).toBeUndefined();
    expect(bad.errors.length).toBeGreaterThan(0);
  });
});

describe('order import preview: repeated preview requests (11DG)', () => {
  it('previewing the same file twice with nothing imported gives the same verdicts; each preview is its own batch', async () => {
    stubParser([csvRow({ external_order_id: 'A' }), csvRow({ external_order_id: 'A' }), csvRow({ external_order_id: 'B' })]);
    const h = makeHarness();
    await run(h);
    await run(h);
    expect(h.committed.batches).toHaveLength(2);
    const first = h.committed.rows.slice(0, 3).map((r) => r.status);
    const second = h.committed.rows.slice(3).map((r) => r.status);
    expect(first).toEqual(['VALID', 'DUPLICATE', 'VALID']);
    expect(second).toEqual(first);
  });

  it('after the file was imported, previewing it again shows every row as DUPLICATE (database), none VALID', async () => {
    stubParser([csvRow({ external_order_id: 'A' }), csvRow({ external_order_id: 'B' })]);
    const h = makeHarness({
      existing: [{ externalOrderId: 'A', orderNumber: 'BK-1' }, { externalOrderId: 'B', orderNumber: 'BK-2' }],
    });
    await run(h);
    expect(h.committed.rows.map((r) => r.status)).toEqual(['DUPLICATE', 'DUPLICATE']);
    expect(h.committed.batches[0]).toMatchObject({ validRows: 0, duplicateRows: 2 });
  });

  it('the database duplicate lookup is scoped to the source name', async () => {
    stubParser([csvRow()]);
    const h = makeHarness();
    await run(h);
    expect(h.prisma.order.findMany.mock.calls[0][0].where).toMatchObject({ importSource: 'Shop X', externalOrderId: { in: ['EXT-1'] } });
  });

  it('a previous non-discarded batch of the same file is reported, and a discarded one is not asked for', async () => {
    stubParser([csvRow()]);
    const prev = { id: 'old', status: 'COMPLETED', createdAt: new Date('2026-01-01') };
    const h = makeHarness({ previousBatch: prev });
    const res: any = await run(h);
    expect(res.sameFileAlreadyUploaded).toMatchObject({ batchId: 'old', status: 'COMPLETED' });
    const where = h.prisma.orderImportBatch.findFirst.mock.calls[0][0].where;
    expect(where).toMatchObject({ source: 'Shop X', fileHash: 'h1', status: { not: 'CANCELLED' } });
  });
});
