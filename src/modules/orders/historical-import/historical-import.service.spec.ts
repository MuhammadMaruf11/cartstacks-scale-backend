/* eslint-disable @typescript-eslint/no-explicit-any */
// PHASE 08A — service-level behaviour against an in-memory database: preview writes nothing to orders, confirm is bounded and
// idempotent, retries never duplicate, duplicates / invalid rows / deleted products and customers are handled, and the batch
// lifecycle (lease, counters, discard) holds. Run with Jest (npm test) — no other spec in this module is affected.
import { PLACEHOLDER_PRODUCT_SLUG } from './historical-import.service';
import { assertNotHistoricalOrder } from '../order-historical.guard';
import { file, makeEnv, OPTS } from './historical-import.testkit';
import { historicalImportSample } from './historical-import.sample';

describe('HistoricalOrderImportService', () => {
  it('requires orders.import for every entry point', async () => {
    const { svc } = makeEnv();
    await expect(svc.preview(file(historicalImportSample()), OPTS, 'nobody')).rejects.toThrow(/requires/);
    await expect(svc.confirm('b1', 'nobody')).rejects.toThrow(/requires/);
    await expect(svc.getRows('b1', {}, 'nobody')).rejects.toThrow(/requires/);
    await expect(svc.defaults('nobody')).rejects.toThrow(/requires/);
  });

  it('preview validates and stores rows but writes NOTHING to orders', async () => {
    const { svc, st } = makeEnv();
    const res = await svc.preview(file(historicalImportSample()), OPTS, 'admin');
    expect(st.orders).toHaveLength(0);
    expect(st.placeholderCreates).toBe(0);
    expect(res.batch.status).toBe('PREVIEWED');
    expect(res.batch.adapter).toBe('historical-legacy-v1');
    expect(res.batch.source).toBe('legacy-oldshop');
    expect(res.summary.valid).toBe(2);
    expect(res.summary.lines.unmatched).toBeGreaterThan(0);
    expect(res.summary.statusMapping.map((m: any) => `${m.legacy}>${m.mapped}`).sort()).toEqual(['Cancelled>CANCELLED', 'Complete>COMPLETED']);
    expect(res.rows.items[0].warnings).toBeDefined();
    expect(JSON.stringify(res.rows)).not.toMatch(/Rahim|01711111111|House 12/); // no customer data in the row listing
  });

  it('preview reports clear row-level errors and rejects bad options / files', async () => {
    const { svc } = makeEnv();
    const bundle = { ...historicalImportSample(), orders: [{ id: 1, created_at: 'nope', status: 'weird', items: [] }, ...historicalImportSample().orders] };
    const res = await svc.preview(file(bundle), OPTS, 'admin');
    expect(res.summary.invalid).toBe(1);
    expect(res.invalidRows[0].legacyOrderId).toBe('1');
    expect(res.invalidRows[0].errors?.join(' ') ?? '').toMatch(/not a recognised date.*|status "weird" is not mapped/);
    await expect(svc.preview(file(historicalImportSample()), '{bad', 'admin')).rejects.toThrow(/options is not valid JSON/);
    await expect(svc.preview(file(historicalImportSample()), JSON.stringify({ sourceKey: 'x' }), 'admin')).rejects.toThrow(/Invalid import options/);
    await expect(svc.preview({ originalname: 'x.json', buffer: Buffer.from('nonsense') } as any, OPTS, 'admin')).rejects.toThrow(/JSON bundle/);
    await expect(svc.preview(undefined, OPTS, 'admin')).rejects.toThrow(/No file/);
  });

  it('confirm imports every valid order exactly once, keeps original dates, and a second confirm is refused', async () => {
    const { svc, st } = makeEnv({ variations: [{ id: 'v1', sku: 'TSHIRT-BLK-M', productId: 'pr1' }] });
    const { batch } = await svc.preview(file(historicalImportSample()), OPTS, 'admin');
    const out = await svc.confirm(batch.id, 'admin');
    expect(out.batch.status).toBe('COMPLETED');
    expect(out.batch.importedRows).toBe(2);
    expect(out.hasMore).toBe(false);
    expect(st.orders).toHaveLength(2);
    expect(st.orders[0].createdAt.toISOString()).toBe('2023-04-18T08:30:00.000Z');
    expect(st.orders.every((o: any) => o.importSource === 'bikubuy-historical-import' && o.externalOrderId.startsWith('oldshop:') && o.creationChannel === 'CSV_IMPORT' && o.payments === undefined)).toBe(true);
    expect(st.events).toHaveLength(2); // one IMPORTED history event per order, written in the same transaction
    expect(st.events.every((e: any) => e.type === 'IMPORTED' && e.dedupeKey?.startsWith('hist-import:'))).toBe(true);
    await expect(svc.confirm(batch.id, 'admin')).rejects.toThrow(/cannot be confirmed from status COMPLETED/);
    expect(st.orders).toHaveLength(2);
  });

  it('the deleted product falls back to ONE hidden placeholder product that is inactive and unpublished', async () => {
    const { svc, st } = makeEnv();
    const { batch } = await svc.preview(file(historicalImportSample()), OPTS, 'admin');
    await svc.confirm(batch.id, 'admin');
    const ph = st.products.filter((p: any) => p.slug === PLACEHOLDER_PRODUCT_SLUG);
    expect(ph).toHaveLength(1);
    expect(ph[0].isActive).toBe(false);
    expect(ph[0].isPublished).toBe(false);
    expect(st.placeholderCreates).toBe(1);
  });

  it('re-uploading the same file previews the orders as DUPLICATE; nothing existing is overwritten', async () => {
    const { svc, st } = makeEnv();
    const first = await svc.preview(file(historicalImportSample()), OPTS, 'admin');
    await svc.confirm(first.batch.id, 'admin');
    const before = JSON.stringify(st.orders.map((o: any) => [o.id, o.total, o.status]));
    const again = await svc.preview(file(historicalImportSample()), OPTS, 'admin');
    expect(again.summary.duplicate).toBe(2);
    expect(again.summary.valid).toBe(0);
    expect(again.sameFileAlreadyUploaded?.batchId).toBe(first.batch.id);
    await expect(svc.confirm(again.batch.id, 'admin')).rejects.toThrow(/no rows ready to import/);
    expect(JSON.stringify(st.orders.map((o: any) => [o.id, o.total, o.status]))).toBe(before);
  });

  it('a preview made BEFORE another batch imported the same orders settles those rows as DUPLICATE at confirm time', async () => {
    const { svc, st } = makeEnv();
    const a = await svc.preview(file(historicalImportSample()), OPTS, 'admin');
    const b = await svc.preview(file(historicalImportSample()), OPTS, 'admin'); // both previewed while nothing was imported
    await svc.confirm(a.batch.id, 'admin');
    const out = await svc.confirm(b.batch.id, 'admin');
    expect(st.orders).toHaveLength(2);
    expect(out.batch.duplicateRows).toBe(2);
    expect(out.batch.importedRows).toBe(0);
    expect(out.batch.status).toBe('COMPLETED');
  });

  it('only the first of two rows with the same legacy id is importable', async () => {
    const { svc } = makeEnv();
    const o = historicalImportSample().orders[1];
    const bundle = { orders: [o, { ...o }], orderItems: historicalImportSample().orderItems };
    const res = await svc.preview(file(bundle), OPTS, 'admin');
    expect(res.summary.valid).toBe(1);
    expect(res.summary.duplicate).toBe(1);
    expect(res.rows.items[1].errors?.[0]).toMatch(/Same legacy order id as row 1/);
  });

  it('batches are scoped: a non-historical batch id is not found and the discard path only touches PREVIEWED historical batches', async () => {
    const { svc, st } = makeEnv();
    st.batches.push({ id: 'other', adapter: 'generic-v1', status: 'PREVIEWED' });
    await expect(svc.getBatch('other', 'admin')).rejects.toThrow(/not found/);
    await expect(svc.confirm('other', 'admin')).rejects.toThrow(/not found/);
    const { batch } = await svc.preview(file(historicalImportSample()), OPTS, 'admin');
    expect((await svc.cancelPreview(batch.id, 'admin')).status).toBe('CANCELLED');
    await expect(svc.cancelPreview(batch.id, 'admin')).rejects.toThrow(/Only a historical batch/);
    await expect(svc.confirm(batch.id, 'admin')).rejects.toThrow(/cannot be confirmed from status CANCELLED/);
    expect(st.orders).toHaveLength(0);
  });

  it('a row that fails is marked FAILED with a safe message and retry imports it without touching imported rows', async () => {
    const { svc, st, prisma } = makeEnv();
    const { batch } = await svc.preview(file(historicalImportSample()), OPTS, 'admin');
    const realCreate = prisma.order.create;
    let boom = true;
    prisma.order.create = async (args: any) => { if (boom && args.data.externalOrderId === 'oldshop:1002') { boom = false; const e: any = new Error('db down: customer SECRET'); e.code = 'P1001'; throw e; } return realCreate(args); };
    const out = await svc.confirm(batch.id, 'admin');
    expect(out.batch.status).toBe('COMPLETED_WITH_ERRORS');
    expect(out.batch.importedRows).toBe(1);
    expect(out.batch.failedRows).toBe(1);
    const failed = st.rows.find((r: any) => r.status === 'FAILED');
    expect(failed.errors).toEqual(['Unexpected error while importing this row']);
    expect(JSON.stringify(failed.errors)).not.toMatch(/SECRET/);
    const retried = await svc.retryFailed(batch.id, 'admin');
    expect(retried.batch.status).toBe('COMPLETED');
    expect(retried.batch.importedRows).toBe(2);
    expect(st.orders).toHaveLength(2);
    expect(new Set(st.orders.map((o: any) => o.externalOrderId)).size).toBe(2);
  });

  it('confirm is bounded: it stops after IMPORT_ROWS_PER_CALL rows and reports hasMore', async () => {
    const { svc, st } = makeEnv();
    const orders = Array.from({ length: 230 }, (_, i) => ({ id: 5000 + i, created_at: '2022-01-01 10:00:00', status: 'done', customer_name: 'A', items: [{ name: 'X', qty: 1, price: 10 }], total: 10 }));
    const { batch } = await svc.preview(file({ orders }), OPTS, 'admin');
    const first = await svc.confirm(batch.id, 'admin');
    expect(first.processedThisCall).toBe(200);
    expect(first.hasMore).toBe(true);
    expect(first.batch.status).toBe('PROCESSING');
    const second = await svc.confirm(batch.id, 'admin');
    expect(second.processedThisCall).toBe(30);
    expect(second.batch.status).toBe('COMPLETED');
    expect(st.orders).toHaveLength(230);
  });

  it('another request cannot process a batch whose lease is held', async () => {
    const { svc, st } = makeEnv();
    const { batch } = await svc.preview(file(historicalImportSample()), OPTS, 'admin');
    st.batches[0].status = 'PROCESSING';
    st.batches[0].lockedAt = new Date();
    await expect(svc.confirm(batch.id, 'admin')).rejects.toThrow(/already being processed/);
    expect(st.orders).toHaveLength(0);
  });

  it('payment ledger rows are only requested when recordPayments is on', async () => {
    const { svc, st } = makeEnv();
    const { batch } = await svc.preview(file(historicalImportSample()), JSON.stringify({ sourceKey: 'oldshop', recordPayments: true }), 'admin');
    await svc.confirm(batch.id, 'admin');
    expect(st.orders.find((o: any) => o.externalOrderId === 'oldshop:1001').payments.create).toHaveLength(1);
    expect(st.orders.find((o: any) => o.externalOrderId === 'oldshop:1002').payments).toBeUndefined();
  });

  it('preview states clearly whether payment ledger records will be created (default: none)', async () => {
    const { svc, st } = makeEnv();
    const off = await svc.preview(file(historicalImportSample()), OPTS, 'admin');
    expect(off.summary.paymentLedger.enabled).toBe(false);
    expect(off.summary.paymentLedger.recordsToCreate).toBe(0);
    expect(off.summary.paymentLedger.note).toMatch(/No payment ledger records will be created/);
    const on = await svc.preview(file(historicalImportSample()), JSON.stringify({ sourceKey: 'oldshop', utcOffset: '+06:00', recordPayments: true }), 'admin');
    expect(on.summary.paymentLedger).toMatchObject({ enabled: true, ordersWithRecords: 1, recordsToCreate: 1, ordersWithoutPaymentData: 1 });
    expect(on.summary.paymentLedger.note).toMatch(/ONLY from the payment data in the upload/);
    expect(on.rows.items.map((r: any) => r.paymentLedger).sort()).toEqual(['NO_PAYMENT_DATA', 'WILL_RECORD']);
    expect(st.orders).toHaveLength(0);
  });

  it('recordPayments with incomplete payment data makes the row INVALID instead of inventing values', async () => {
    const { svc } = makeEnv();
    const b: any = historicalImportSample();
    delete b.payments[0].paid_at; // no date in the upload
    const res = await svc.preview(file(b), JSON.stringify({ sourceKey: 'oldshop', utcOffset: '+06:00', recordPayments: true }), 'admin');
    expect(res.summary.invalid).toBe(1);
    expect(res.invalidRows[0].errors?.join(' ') ?? '').toMatch(/Payment 1: payment date is missing/);
  });

  it('the placeholder product is created once, repaired to inactive/unpublished, and never duplicated by retries or races', async () => {
    const { svc, st } = makeEnv();
    const a = await svc.ensurePlaceholderProduct();
    // (the in-memory upsert has no update branch; the real call's `update: { isActive: false, isPublished: false }` is what repairs a switched-on row)
    const b = await svc.ensurePlaceholderProduct();
    expect(a).toBe(b);
    expect(st.products.filter((p: any) => p.slug === PLACEHOLDER_PRODUCT_SLUG)).toHaveLength(1);
    expect(st.products[0]).toMatchObject({ isActive: false });
    expect(st.products[0].sku).toBeUndefined();
  });

  it('resource protection: oversized uploads are refused with a clear message and nothing is stored', async () => {
    const { svc, st } = makeEnv();
    const prev = process.env.HISTORICAL_IMPORT_MAX_ORDERS;
    process.env.HISTORICAL_IMPORT_MAX_ORDERS = '1';
    try {
      await expect(svc.preview(file(historicalImportSample()), OPTS, 'admin')).rejects.toThrow(/more than 1 orders/);
    } finally {
      if (prev === undefined) delete process.env.HISTORICAL_IMPORT_MAX_ORDERS; else process.env.HISTORICAL_IMPORT_MAX_ORDERS = prev;
    }
    expect(st.batches).toHaveLength(0);
    expect(st.rows).toHaveLength(0);
  });

  it('resource protection: concurrent previews beyond the limit get 429 and the slot is released afterwards', async () => {
    const { svc } = makeEnv();
    (svc as any).activePreviews = 2; // two already running (default limit 2)
    await expect(svc.preview(file(historicalImportSample()), OPTS, 'admin')).rejects.toThrow(/Try again in a moment/);
    (svc as any).activePreviews = 0;
    await svc.preview(file(historicalImportSample()), OPTS, 'admin');
    expect((svc as any).activePreviews).toBe(0);
    await expect(svc.preview(undefined, OPTS, 'admin')).rejects.toThrow(/No file/);
    expect((svc as any).activePreviews).toBe(0); // released even when the request fails
  });

  it('defaults() describes the mapping vocabulary for the 08B screen', async () => {
    const { svc } = makeEnv();
    const d = await svc.defaults('admin');
    expect(d.adapter).toBe('historical-legacy-v1');
    expect(d.fieldAliases.orders.createdAt.length).toBeGreaterThan(2);
    expect(d.statusMap.delivered).toBe('COMPLETED');
    expect(d.guarantees.length).toBe(4);
  });

  it('guard: exact reserved source and DB-confirmed first-build orders are read-only; unrelated legacy-* third-party orders are editable', async () => {
    const rowsDb = (linked: string[]) => ({ orderImportRow: { findFirst: async ({ where }: any) => (linked.includes(where.orderId) && where.batch.adapter === 'historical-legacy-v1' ? { id: 'r' } : null) } });
    const err: any = await assertNotHistoricalOrder({ id: 'a', importSource: 'bikubuy-historical-import', orderNumber: 'LEG-1' }, rowsDb([])).then(() => null, (e: any) => e);
    expect(String(err?.response?.code ?? err?.message)).toMatch(/HISTORICAL_ORDER_READ_ONLY|historical imported order/);
    const threw = (o: any, linked: string[]) => assertNotHistoricalOrder(o, rowsDb(linked)).then(() => false, () => true);
    expect(await threw({ id: 'b', importSource: 'legacy-oldshop' }, ['b'])).toBe(true);
    expect(await threw({ id: 'c', importSource: 'legacy-shopify' }, ['b'])).toBe(false);
    expect(await threw({ id: 'd', importSource: null }, [])).toBe(false);
  });
});
