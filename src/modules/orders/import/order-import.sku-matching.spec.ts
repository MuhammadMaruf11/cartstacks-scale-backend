/* eslint-disable @typescript-eslint/no-explicit-any */
import { OrderImportService } from './order-import.service';
import {
  buildSkuIndex,
  distinctImportSkus,
  importSkuKey,
  lineSkuProblem,
  skuProblemMessage,
} from './order-import-sku.util';

// MOCKED-PRISMA UNIT TESTS (control flow / matching rules only). The database-side case-insensitive filter
// (`mode: 'insensitive'`) and the real unique indexes are NOT exercised here; that needs PostgreSQL.

describe('order-import SKU util (pure)', () => {
  it('importSkuKey trims and case-folds; blank/null/undefined -> empty', () => {
    expect(importSkuKey('  TS-Red-M ')).toBe('ts-red-m');
    expect(importSkuKey('')).toBe('');
    expect(importSkuKey('   ')).toBe('');
    expect(importSkuKey(null)).toBe('');
    expect(importSkuKey(undefined)).toBe('');
  });

  it('distinctImportSkus folds case/whitespace duplicates and drops blanks', () => {
    expect(distinctImportSkus(['abc', ' ABC ', 'Abc', 'x', '', '  ', null])).toEqual(['abc', 'x']);
  });

  it('lowercase and uppercase lines both resolve to the stored variation', () => {
    const idx = buildSkuIndex([{ id: 'v1', sku: 'TS-RED-M' }], ['ts-red-m', 'TS-RED-M']);
    expect(lineSkuProblem('ts-red-m', idx)).toBeNull();
    expect(lineSkuProblem('TS-RED-M', idx)).toBeNull();
    expect(lineSkuProblem('Ts-Red-m', idx)).toBeNull();
    expect(idx.byKey.get('ts-red-m')!.id).toBe('v1');
  });

  it('surrounding whitespace is ignored', () => {
    const idx = buildSkuIndex([{ id: 'v1', sku: 'TS-RED-M' }], ['  ts-red-m  ']);
    expect(lineSkuProblem('  ts-red-m  ', idx)).toBeNull();
  });

  it('a blank SKU is a "no SKU" problem, never a match', () => {
    const idx = buildSkuIndex([{ id: 'v1', sku: 'A' }], ['A']);
    expect(lineSkuProblem('', idx)).toEqual({ kind: 'blank' });
    expect(lineSkuProblem('   ', idx)).toEqual({ kind: 'blank' });
    expect(lineSkuProblem(undefined, idx)).toEqual({ kind: 'blank' });
    expect(skuProblemMessage({ kind: 'blank' })).toBe('Order line has no SKU');
  });

  it('an unknown SKU is "missing"', () => {
    const idx = buildSkuIndex([{ id: 'v1', sku: 'A' }], ['B']);
    expect(lineSkuProblem('B', idx)).toEqual({ kind: 'missing', sku: 'B' });
  });

  it('legacy variations whose SKUs fold to the same value are ambiguous (none is picked)', () => {
    const idx = buildSkuIndex(
      [{ id: 'v1', sku: 'abc' }, { id: 'v2', sku: 'ABC' }, { id: 'v3', sku: 'other' }],
      ['abc', 'other'],
    );
    expect(idx.byKey.has('abc')).toBe(false);
    expect(idx.ambiguous.has('abc')).toBe(true);
    expect(lineSkuProblem('Abc', idx)).toEqual({ kind: 'ambiguous', sku: 'Abc' });
    expect(lineSkuProblem('other', idx)).toBeNull(); // unrelated SKUs are unaffected
    const msg = skuProblemMessage({ kind: 'ambiguous', sku: 'Abc' });
    expect(msg).toContain('more than one');
    expect(msg).not.toMatch(/v1|v2/); // no internal ids
  });

  it('the same variation returned twice is not ambiguous', () => {
    const idx = buildSkuIndex([{ id: 'v1', sku: 'abc' }, { id: 'v1', sku: 'abc' }], ['abc']);
    expect(idx.ambiguous.size).toBe(0);
  });

  it('rows the database returned that do not fold to a requested SKU are ignored (wildcard safety)', () => {
    const idx = buildSkuIndex([{ id: 'v9', sku: 'AXB' }], ['a_b']);
    expect(idx.byKey.size).toBe(0);
  });
});

function makeService(variations: any[]) {
  const orderCreate = jest.fn().mockResolvedValue({ id: 'o1' });
  const inventoryUpdate = jest.fn();
  const rowUpdate = jest.fn();
  const tx: any = {
    orderImportRow: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), update: rowUpdate },
    order: { findFirst: jest.fn().mockResolvedValue(null), create: orderCreate },
    productVariation: { findMany: jest.fn().mockResolvedValue(variations) },
    inventory: { updateMany: inventoryUpdate, update: inventoryUpdate },
    stockLedger: { create: inventoryUpdate },
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
  };
  const prisma: any = {
    orderImportBatch: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({ status: 'PROCESSING' }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'b1', source: 'Shop X', status: 'COMPLETED', importedRows: 1 }),
      update: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'b1' }),
    },
    orderImportRow: {
      findMany: jest.fn(),
      groupBy: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0), // 11DH: scrubbed-payload pre-check
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    order: { findMany: jest.fn().mockResolvedValue([]) },
    productVariation: { findMany: jest.fn().mockResolvedValue(variations) },
    $transaction: jest.fn((fn: any) => fn(tx)),
  };
  const svc = new OrderImportService(prisma, { userHasPermission: jest.fn().mockResolvedValue(true) } as any, { record: jest.fn() } as any);
  (svc as any).getBatch = jest.fn().mockResolvedValue({ id: 'b1', status: 'COMPLETED' });
  return { svc, prisma, tx, orderCreate, inventoryUpdate, rowUpdate };
}

const normalizedWith = (skus: string[]) => ({
  externalOrderId: 'EXT-1', customerName: 'A', customerPhone: '01712345678', customerEmail: null, shippingAddress: 'Somewhere 12',
  lines: skus.map((sku) => ({ sku, quantity: 1, unitPrice: 100 })),
  subtotal: 100 * skus.length, discountAmount: 0, deliveryCharge: 0, total: 100 * skus.length,
  externalStatus: 'delivered', externalPaymentStatus: 'paid', orderedAt: null,
});

async function confirmWith(variations: any[], skus: string[]) {
  const h = makeService(variations);
  h.prisma.orderImportRow.findMany = jest.fn()
    .mockResolvedValueOnce([{ id: 'r1', rowNumber: 2, status: 'VALID', normalized: normalizedWith(skus) }])
    .mockResolvedValue([]);
  jest.spyOn(require('../numbering/order-number.db'), 'allocateOrderNumber').mockResolvedValue({ orderNumber: 'BK-000005', source: 'GENERATED', externalOrderNumber: null, scope: 'GLOBAL' });
  jest.spyOn(require('../numbering/order-number.db'), 'resolveOrderStoreId').mockResolvedValue(null);
  await h.svc.confirm('b1', 'u1');
  return h;
}

const V = (id: string, sku: string) => ({ id, sku, productId: 'p-' + id, product: { id: 'p-' + id, name: 'P' } });

describe('order import: actual import SKU matching', () => {
  it('lowercase file SKU matches an uppercase stored SKU; skuSnapshot keeps the FILE value; stock untouched', async () => {
    const h = await confirmWith([V('v1', 'TS-RED-M')], ['ts-red-m']);
    expect(h.orderCreate).toHaveBeenCalledTimes(1);
    const item = h.orderCreate.mock.calls[0][0].data.items.create[0];
    expect(item.productVariationId).toBe('v1');
    expect(item.skuSnapshot).toBe('ts-red-m');
    expect(h.inventoryUpdate).not.toHaveBeenCalled();
    expect(h.rowUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'IMPORTED' }) }));
  });

  it('uppercase file SKU matches a lowercase stored SKU', async () => {
    const h = await confirmWith([V('v1', 'ts-red-m')], ['TS-RED-M']);
    expect(h.orderCreate.mock.calls[0][0].data.items.create[0]).toMatchObject({ productVariationId: 'v1', skuSnapshot: 'TS-RED-M' });
  });

  it('surrounding whitespace in the line SKU still matches', async () => {
    const h = await confirmWith([V('v1', 'TS-RED-M')], ['  ts-red-m ']);
    expect(h.orderCreate).toHaveBeenCalledTimes(1);
    expect(h.orderCreate.mock.calls[0][0].data.items.create[0].productVariationId).toBe('v1');
  });

  it('a missing SKU marks the row FAILED and creates no order', async () => {
    const h = await confirmWith([V('v1', 'TS-RED-M')], ['NOPE']);
    expect(h.orderCreate).not.toHaveBeenCalled();
    const call = h.prisma.orderImportRow.updateMany.mock.calls.find((c: any[]) => c[0]?.data?.status === 'FAILED');
    expect(call).toBeDefined();
    expect(JSON.stringify(call[0].data.errors)).toContain('does not match any');
  });

  it('a blank line SKU marks the row FAILED and creates no order', async () => {
    const h = await confirmWith([V('v1', 'TS-RED-M')], ['   ']);
    expect(h.orderCreate).not.toHaveBeenCalled();
    const call = h.prisma.orderImportRow.updateMany.mock.calls.find((c: any[]) => c[0]?.data?.status === 'FAILED');
    expect(JSON.stringify(call[0].data.errors)).toContain('no SKU');
  });

  it('ambiguous legacy SKUs (abc / ABC) fail the row with a safe message; no arbitrary variation is used', async () => {
    const h = await confirmWith([V('v1', 'abc'), V('v2', 'ABC')], ['Abc']);
    expect(h.orderCreate).not.toHaveBeenCalled();
    const call = h.prisma.orderImportRow.updateMany.mock.calls.find((c: any[]) => c[0]?.data?.status === 'FAILED');
    const text = JSON.stringify(call[0].data.errors);
    expect(text).toContain('more than one');
    expect(text).not.toMatch(/v1|v2|p-v/);
  });

  it('the lookup is case-insensitive at the database filter level', async () => {
    const h = await confirmWith([V('v1', 'TS-RED-M')], ['ts-red-m']);
    const where = h.tx.productVariation.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ OR: [{ sku: { equals: 'ts-red-m', mode: 'insensitive' } }] });
  });
});

describe('order import: preview SKU matching', () => {
  // The CSV text parser is replaced by fixed rows (so this spec needs no csv-parse); the REAL generic adapter maps
  // each row and the REAL preview() runs the SKU resolution.
  async function preview(variations: any[], items: string) {
    const h = makeService(variations);
    const fileUtil = require('./order-import-file.util');
    const { GENERIC_REQUIRED } = require('./generic-csv.adapter');
    jest.spyOn(fileUtil, 'validateImportUpload').mockReturnValue(Buffer.from('x'));
    jest.spyOn(fileUtil, 'parseImportCsv').mockReturnValue({
      headers: [...GENERIC_REQUIRED],
      fileHash: 'h1',
      rows: [{
        external_order_id: 'EXT-1', customer_name: 'Ann', customer_phone: '01712345678',
        shipping_address: 'House 1, Road 2, Dhaka', items, subtotal: '100', total: '100',
      }],
    });
    let rows: any[] = [];
    h.prisma.orderImportRow.createMany = jest.fn(async (a: any) => {
      rows = a.data;
      return { count: rows.length };
    });
    h.prisma.orderImportBatch.create = jest.fn().mockResolvedValue({ id: 'b1', validRows: 0, invalidRows: 0, duplicateRows: 0 });
    // 11DG: preview writes the batch and its rows inside one $transaction, through the transaction client
    h.tx.orderImportBatch = { create: (x: any) => h.prisma.orderImportBatch.create(x) };
    h.tx.orderImportRow.createMany = (x: any) => h.prisma.orderImportRow.createMany(x);
    (h.svc as any).getRows = jest.fn().mockResolvedValue({ items: [] });
    await h.svc.preview({ originalname: 'o.csv', size: 10, buffer: Buffer.from('x') }, 'generic-v1', 'Shop X', 'u1');
    return { rows, h };
  }

  it.each([
    ['lowercase file vs uppercase stored', 'ts-red-m*1*100', 'TS-RED-M'],
    ['uppercase file vs lowercase stored', 'TS-RED-M*1*100', 'ts-red-m'],
    ['whitespace around the SKU', '  ts-red-m  *1*100', 'TS-RED-M'],
  ])('%s: row stays VALID', async (_n, items, stored) => {
    const { rows } = await preview([{ id: 'v1', sku: stored }], items);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('VALID');
  });

  it('missing SKU -> INVALID with a clear error', async () => {
    const { rows } = await preview([{ id: 'v1', sku: 'A' }], 'nope*1*100');
    expect(rows[0].status).toBe('INVALID');
    expect(JSON.stringify(rows[0].errors)).toContain('does not match any');
  });

  it('ambiguous legacy SKUs -> INVALID with an ambiguity error, no ids leaked', async () => {
    const { rows } = await preview([{ id: 'v1', sku: 'abc' }, { id: 'v2', sku: 'ABC' }], 'Abc*1*100');
    expect(rows[0].status).toBe('INVALID');
    const text = JSON.stringify(rows[0].errors);
    expect(text).toContain('more than one');
    expect(text).not.toMatch(/v1|v2/);
  });

  it('preview and import agree: the same stored data gives the same verdict for the same SKU', async () => {
    const stored = [{ id: 'v1', sku: 'abc' }, { id: 'v2', sku: 'ABC' }];
    const { rows } = await preview(stored, 'abc*1*100');
    const imp = await confirmWith(stored.map((s) => V(s.id, s.sku)), ['abc']);
    expect(rows[0].status).toBe('INVALID');
    expect(imp.orderCreate).not.toHaveBeenCalled();
  });
});
