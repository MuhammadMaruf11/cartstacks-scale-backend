/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException } from '@nestjs/common';
import { OrderImportService } from './order-import.service';
import { genericCsvAdapter, GENERIC_REQUIRED } from './generic-csv.adapter';

// PHASE 11DF - regression tests for the order import VALIDATION FLOW (preview -> confirm / retry).
// MOCKED-PRISMA UNIT TESTS: they prove control flow and which statuses are written / fetched. They do NOT prove real
// PostgreSQL behaviour (unique indexes, locks). The CSV text parser is replaced by fixed rows (no csv-parse needed); the
// REAL generic adapter maps each row and the REAL service runs.

const good = {
  external_order_id: 'EXT-1', customer_name: 'Ann', customer_phone: '01712345678',
  shipping_address: 'House 1, Road 2, Dhaka', items: 'S1*1*100', subtotal: '100', total: '100',
};
const csvRow = (over: Record<string, string> = {}) => ({ ...good, ...over });

function makeService(variations: any[] = [{ id: 'v1', sku: 'S1', productId: 'p1', product: { id: 'p1', name: 'P' } }]) {
  const orderCreate = jest.fn().mockResolvedValue({ id: 'o1' });
  const inventoryUpdate = jest.fn();
  const tx: any = {
    orderEvent: { create: jest.fn().mockResolvedValue({ id: 'ev1' }) },
    orderImportRow: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), update: jest.fn() },
    order: { findFirst: jest.fn().mockResolvedValue(null), create: orderCreate },
    productVariation: { findMany: jest.fn().mockResolvedValue(variations) },
    productStore: { findMany: jest.fn().mockResolvedValue([]) },
    inventory: { updateMany: inventoryUpdate, update: inventoryUpdate },
    stockLedger: { create: inventoryUpdate },
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
  };
  const prisma: any = {
    orderImportBatch: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({ status: 'PROCESSING' }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'b1', source: 'Shop X', adapter: 'generic-v1', status: 'COMPLETED', importedRows: 0 }),
      update: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'b1', validRows: 0, invalidRows: 0, duplicateRows: 0 }),
    },
    orderImportRow: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      groupBy: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    order: { findMany: jest.fn().mockResolvedValue([]) },
    productVariation: { findMany: jest.fn().mockResolvedValue(variations) },
    $transaction: jest.fn((fn: any) => fn(tx)),
  };
  const svc = new OrderImportService(prisma, { userHasPermission: jest.fn().mockResolvedValue(true) } as any, { record: jest.fn() } as any);
  (svc as any).getBatch = jest.fn().mockResolvedValue({ id: 'b1', status: 'COMPLETED', importedRows: 0, failedRows: 0 });
  return { svc, prisma, tx, orderCreate, inventoryUpdate };
}

function stubNumbering() {
  jest.spyOn(require('../numbering/order-number.db'), 'allocateOrderNumber').mockResolvedValue({ orderNumber: 'BK-000005', source: 'GENERATED', externalOrderNumber: null, scope: 'GLOBAL' });
  jest.spyOn(require('../numbering/order-number.db'), 'resolveOrderStoreId').mockResolvedValue(null);
}

afterEach(() => jest.restoreAllMocks());

// ------------------------------------------------------------------------------------------------ preview
async function preview(rowsIn: { raw: Record<string, string>; rowNumber?: number }[], opts: { existing?: any[]; variations?: any[] } = {}) {
  const h = makeService(opts.variations);
  const fileUtil = require('./order-import-file.util');
  jest.spyOn(fileUtil, 'validateImportUpload').mockReturnValue(Buffer.from('x'));
  jest.spyOn(fileUtil, 'parseImportCsv').mockReturnValue({
    headers: [...GENERIC_REQUIRED],
    fileHash: 'h1',
    rows: rowsIn.map((r) => r.raw),
    rowNumbers: rowsIn.map((r, i) => r.rowNumber ?? i + 2),
  });
  h.prisma.order.findMany = jest.fn().mockResolvedValue(opts.existing ?? []);
  let stored: any[] = [];
  h.prisma.orderImportRow.createMany = jest.fn(async (a: any) => {
    stored = stored.concat(a.data);
    return { count: a.data.length };
  });
  // 11DG: preview writes the batch and its rows inside one $transaction, through the transaction client
  h.tx.orderImportBatch = { create: (x: any) => h.prisma.orderImportBatch.create(x) };
  h.tx.orderImportRow.createMany = (x: any) => h.prisma.orderImportRow.createMany(x);
  (h.svc as any).getRows = jest.fn().mockResolvedValue({ items: [] });
  await h.svc.preview({ originalname: 'o.csv', size: 10, buffer: Buffer.from('x') }, 'generic-v1', 'Shop X', 'u1');
  return { rows: stored, batchData: h.prisma.orderImportBatch.create.mock.calls[0][0].data, h };
}
const statuses = (rows: any[]) => rows.map((r) => r.status);

describe('order import preview: duplicate ids inside the file (11DF)', () => {
  it('a SKU-invalid FIRST row does not claim the id: the later valid row with the same id stays VALID', async () => {
    const { rows } = await preview([
      { raw: csvRow({ items: 'NOPE*1*100' }), rowNumber: 2 },
      { raw: csvRow(), rowNumber: 5 },
    ]);
    expect(statuses(rows)).toEqual(['INVALID', 'VALID']);
    expect(rows.map((r) => r.rowNumber)).toEqual([2, 5]);
    expect(JSON.stringify(rows[0].errors)).toContain('does not match any');
    expect(rows[1].errors).toBeUndefined();
  });

  it('two valid rows with one id: the first stays VALID, the second is a DUPLICATE naming the ORIGINAL file row number', async () => {
    const { rows } = await preview([
      { raw: csvRow(), rowNumber: 2 },
      { raw: csvRow(), rowNumber: 4 }, // a blank line sits between them in the file
    ]);
    expect(statuses(rows)).toEqual(['VALID', 'DUPLICATE']);
    expect(rows[1].errors).toEqual(['Same external order id as row 2 in this file']);
  });

  it('an adapter-invalid first row also leaves the id to the later valid row (existing behaviour kept)', async () => {
    const { rows } = await preview([{ raw: csvRow({ customer_phone: 'abc' }) }, { raw: csvRow() }]);
    expect(statuses(rows)).toEqual(['INVALID', 'VALID']);
  });

  it('a first row that already exists in the database is a DUPLICATE of it; the same id again in the file is a DUPLICATE too, never VALID', async () => {
    const { rows, h } = await preview([{ raw: csvRow() }, { raw: csvRow() }], {
      existing: [{ externalOrderId: 'EXT-1', orderNumber: 'BK-000001' }],
    });
    expect(statuses(rows)).toEqual(['DUPLICATE', 'DUPLICATE']);
    expect(rows[0].errors).toEqual(['Already imported from "Shop X" as order BK-000001']);
    expect(h.prisma.order.findMany.mock.calls[0][0].where).toMatchObject({ importSource: 'Shop X' });
  });

  it('different ids stay independent; the batch counters equal the stored row statuses', async () => {
    const { rows, batchData } = await preview([
      { raw: csvRow({ external_order_id: 'A' }) },
      { raw: csvRow({ external_order_id: 'B', items: 'NOPE*1*100' }) },
      { raw: csvRow({ external_order_id: 'A' }) },
      { raw: csvRow({ external_order_id: 'C' }) },
    ]);
    expect(statuses(rows)).toEqual(['VALID', 'INVALID', 'DUPLICATE', 'VALID']);
    expect(batchData).toMatchObject({ totalRows: 4, validRows: 2, invalidRows: 1, duplicateRows: 1 });
  });

  it('a later row that is both a repeated id and has an unknown SKU is reported INVALID (the stronger reason), never imported', async () => {
    const { rows } = await preview([{ raw: csvRow() }, { raw: csvRow({ items: 'NOPE*1*100' }) }]);
    expect(statuses(rows)).toEqual(['VALID', 'INVALID']);
  });

  it('only VALID rows keep a normalized payload that confirm can import: INVALID rows have none', async () => {
    const { rows } = await preview([{ raw: csvRow() }, { raw: csvRow({ external_order_id: 'B', total: '5' }) }]);
    expect(rows[0].normalized).toBeDefined();
    expect(rows[1].status).toBe('INVALID');
    expect(rows[1].normalized).toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------------ confirm / retry
async function run(row: any, mode: 'confirm' | 'retry' = 'confirm') {
  const h = makeService();
  stubNumbering();
  h.prisma.orderImportRow.findMany = jest.fn().mockResolvedValueOnce([row]).mockResolvedValue([]);
  await (mode === 'confirm' ? h.svc.confirm('b1', 'u1') : h.svc.retryFailed('b1', 'u1'));
  return h;
}
const okRaw = csvRow();
const okNormalized = () => {
  const r = genericCsvAdapter.mapRow(okRaw);
  if (!r.ok) throw new Error('fixture invalid');
  return r.order;
};
const markedWith = (h: any, status: string) =>
  h.prisma.orderImportRow.updateMany.mock.calls.find((c: any[]) => c[0]?.data?.status === status);

describe('order import confirm / retry: the retained row is re-checked before an order is written (11DF)', () => {
  // A batch previewed under older rules holds a `normalized` the current adapter would reject (here: 11DE phone rule).
  const staleRaw = csvRow({ customer_phone: '0171\n2345678' });
  const staleNormalized = { ...okNormalized(), customerPhone: '0171\n2345678' };

  it('confirm: a row the current adapter rejects is marked INVALID with its reasons and NO order is created', async () => {
    const h = await run({ id: 'r1', rowNumber: 2, status: 'VALID', raw: staleRaw, normalized: staleNormalized });
    expect(h.orderCreate).not.toHaveBeenCalled();
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
    const call = markedWith(h, 'INVALID');
    expect(call).toBeDefined();
    expect(call[0].where).toMatchObject({ id: 'r1', status: { not: 'IMPORTED' } });
    expect(JSON.stringify(call[0].data.errors)).toContain('customer_phone');
    expect(h.inventoryUpdate).not.toHaveBeenCalled();
  });

  it('retry: a FAILED row that no longer passes is INVALID, not retried into an order', async () => {
    const h = await run({ id: 'r1', rowNumber: 2, status: 'FAILED', raw: staleRaw, normalized: staleNormalized }, 'retry');
    expect(h.orderCreate).not.toHaveBeenCalled();
    expect(markedWith(h, 'INVALID')).toBeDefined();
    expect(markedWith(h, 'FAILED')).toBeUndefined();
  });

  it('a row that still passes is imported exactly as before, from the stored normalized data', async () => {
    const h = await run({ id: 'r1', rowNumber: 2, status: 'VALID', raw: okRaw, normalized: okNormalized() });
    expect(h.orderCreate).toHaveBeenCalledTimes(1);
    expect(h.orderCreate.mock.calls[0][0].data).toMatchObject({ importSource: 'Shop X', externalOrderId: 'EXT-1', customerPhone: '01712345678', total: 100 });
    expect(markedWith(h, 'INVALID')).toBeUndefined();
    expect(h.inventoryUpdate).not.toHaveBeenCalled();
  });

  it('a scrubbed payload (raw {} / normalized null, after retention) is still FAILED safely and creates nothing', async () => {
    const h = await run({ id: 'r1', rowNumber: 2, status: 'VALID', raw: {}, normalized: null });
    expect(h.orderCreate).not.toHaveBeenCalled();
    expect(JSON.stringify(markedWith(h, 'FAILED')[0].data.errors)).toContain('no validated data');
  });

  it('with raw already scrubbed to {} the re-check is skipped (nothing to check against) and the stored data is used', async () => {
    const h = await run({ id: 'r1', rowNumber: 2, status: 'VALID', raw: {}, normalized: okNormalized() });
    expect(h.orderCreate).toHaveBeenCalledTimes(1);
  });
});

describe('order import: invalid / duplicate rows cannot reach order creation', () => {
  it('confirm only ever asks for VALID rows; retry for VALID and FAILED rows - never INVALID, DUPLICATE or IMPORTED', async () => {
    const c = await run({ id: 'r1', rowNumber: 2, status: 'VALID', raw: okRaw, normalized: okNormalized() }, 'confirm');
    expect(c.prisma.orderImportRow.findMany.mock.calls[0][0].where.status).toEqual({ in: ['VALID'] });
    const r = await run({ id: 'r1', rowNumber: 2, status: 'FAILED', raw: okRaw, normalized: okNormalized() }, 'retry');
    expect(r.prisma.orderImportRow.findMany.mock.calls[0][0].where.status).toEqual({ in: ['VALID', 'FAILED'] });
  });

  it('even if a non-importable row is handed to the importer, the in-transaction claim (VALID/FAILED only) stops it', async () => {
    const h = makeService();
    stubNumbering();
    h.tx.orderImportRow.updateMany = jest.fn().mockResolvedValue({ count: 0 }); // the row is INVALID / DUPLICATE / IMPORTED in the database
    h.prisma.orderImportRow.findMany = jest.fn().mockResolvedValueOnce([{ id: 'r9', rowNumber: 2, status: 'VALID', raw: okRaw, normalized: okNormalized() }]).mockResolvedValue([]);
    await h.svc.confirm('b1', 'u1');
    // 11DI: confirm's claim is VALID only (retry's stays VALID/FAILED, see the 11DI lifecycle spec)
    expect(h.tx.orderImportRow.updateMany.mock.calls[0][0].where.status).toEqual({ in: ['VALID'] });
    expect(h.orderCreate).not.toHaveBeenCalled();
  });

  it('a row already in the database as an imported order becomes DUPLICATE at confirm and creates nothing', async () => {
    const h = makeService();
    stubNumbering();
    h.tx.order.findFirst = jest.fn().mockResolvedValue({ orderNumber: 'BK-000001' });
    h.prisma.orderImportRow.findMany = jest.fn().mockResolvedValueOnce([{ id: 'r1', rowNumber: 2, status: 'VALID', raw: okRaw, normalized: okNormalized() }]).mockResolvedValue([]);
    await h.svc.confirm('b1', 'u1');
    expect(h.orderCreate).not.toHaveBeenCalled();
    expect(markedWith(h, 'DUPLICATE')).toBeDefined();
  });
});

// ------------------------------------------------------------------------------------------------ row listing filter
describe('order import row listing: status filter (11DF)', () => {
  const list = (status: string) => {
    const h = makeService();
    return { h, p: h.svc.getRows('b1', { status }, 'u1') };
  };

  it.each(['toString', 'constructor', 'hasOwnProperty', '__proto__', 'valueOf', 'valid', 'bogus'])(
    '"%s" is rejected as an invalid status filter (400, never passed to the database)',
    async (s) => {
      const { h, p } = list(s);
      await expect(p).rejects.toBeInstanceOf(BadRequestException);
      expect(h.prisma.orderImportRow.findMany).not.toHaveBeenCalled();
    },
  );

  it.each(['VALID', 'INVALID', 'DUPLICATE', 'IMPORTED', 'FAILED'])('"%s" is still accepted and filters the query', async (s) => {
    const { h, p } = list(s);
    await p;
    expect(h.prisma.orderImportRow.findMany.mock.calls[0][0].where).toMatchObject({
      batchId: 'b1', status: s, batch: { adapter: { not: 'historical-legacy-v1' } },
    });
  });

  it('no filter lists every status', async () => {
    const h = makeService();
    await h.svc.getRows('b1', {}, 'u1');
    expect(h.prisma.orderImportRow.findMany.mock.calls[0][0].where).toEqual({
      batchId: 'b1', batch: { adapter: { not: 'historical-legacy-v1' } },
    });
  });
});
