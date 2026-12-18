/* eslint-disable @typescript-eslint/no-explicit-any */
// PHASE 08C — recovery behaviour of the historical import against the in-memory database (historical-import.testkit.ts):
// interrupted-batch resume, single failed-row retry, concurrent runs, state accuracy, discard rules, audit and safety.
// Run with Jest (npm test) or offline: npm run test:historical-recovery
import { readFileSync } from 'node:fs';
import { file, makeEnv, OPTS } from './historical-import.testkit';
import { HistoricalOrderImportService } from './historical-import.service';

const ordersFile = (n: number) => ({
  orders: Array.from({ length: n }, (_, i) => ({
    id: 7000 + i, created_at: '2022-01-01 10:00:00', status: 'done', customer_name: 'Zed Privacy', customer_email: 'zed.privacy@example.com',
    items: [{ name: 'X', qty: 1, price: 10 }], total: 10,
  })),
});
const STALE = () => new Date(Date.now() - 6 * 60 * 1000); // older than the 5-minute lease

/** Makes order creation fail (as a database outage would) for the given external ids until healed. */
function failing(prisma: any, ids: string[]) {
  const real = prisma.order.create;
  const left = new Set(ids);
  prisma.order.create = async (args: any) => {
    if (left.has(args.data.externalOrderId)) { const e: any = new Error('db down: Zed Privacy zed.privacy@example.com'); e.code = 'P1001'; throw e; }
    return real(args);
  };
  return { heal: () => left.clear() };
}

async function previewed(n: number, env = makeEnv()) {
  const { batch } = await env.svc.preview(file(ordersFile(n)), OPTS, 'admin');
  return { ...env, batchId: batch.id as string };
}
/** a row is found by the LEGACY id (the order it creates carries `oldshop:<legacy id>`) */
const rowOf = (st: any, legacyId: string) => st.rows.find((r: any) => r.externalOrderId === legacyId);

describe('08C interrupted import recovery', () => {
  it('identifies an interrupted batch (stale lease) and resumes it without recreating any imported order', async () => {
    const { svc, st, batchId } = await previewed(230);
    await svc.confirm(batchId, 'admin'); // 200 rows, then the run "ends"
    st.batches[0].lockedAt = STALE(); // the process died: a lease nobody renews
    const b = await svc.getBatch(batchId, 'admin');
    expect(b.status).toBe('PROCESSING');
    expect(b.recovery.state).toBe('INTERRUPTED');
    expect(b.recovery.interruptedReason).toBe('LEASE_EXPIRED');
    expect(b.recovery.actions.resume).toBe(true);
    expect(b.recovery.counts.pending).toBe(30);
    const before = new Map(st.orders.map((o: any) => [o.externalOrderId, o.id]));
    const out = await svc.resume(batchId, 'admin');
    expect(out.processedThisCall).toBe(30);
    expect(out.batch.status).toBe('COMPLETED');
    expect(out.batch.recovery.state).toBe('COMPLETED');
    expect(st.orders).toHaveLength(230);
    expect(new Set(st.orders.map((o: any) => o.externalOrderId)).size).toBe(230);
    for (const [ext, id] of before) expect(st.orders.find((o: any) => o.externalOrderId === ext).id).toBe(id); // untouched
    expect(st.audits.some((a: any) => a.action === 'historical_import.resume' && a.before?.state === 'INTERRUPTED' && a.before?.interruptedReason === 'LEASE_EXPIRED')).toBe(true);
  });

  it('a batch stopped between calls (no lease) is also resumable; a live lease is not interruptible', async () => {
    const { svc, st, batchId } = await previewed(230);
    await svc.confirm(batchId, 'admin');
    const stopped = await svc.getBatch(batchId, 'admin');
    expect(stopped.recovery.state).toBe('INTERRUPTED');
    expect(stopped.recovery.interruptedReason).toBe('STOPPED');
    st.batches[0].lockedAt = new Date(); // another request is running right now
    const live = await svc.getBatch(batchId, 'admin');
    expect(live.recovery.state).toBe('PROCESSING');
    expect(live.recovery.actions.resume).toBe(false);
    expect(live.recovery.actions.discard).toBe(false);
    await expect(svc.resume(batchId, 'admin')).rejects.toThrow(/already being processed/);
    expect(st.orders).toHaveLength(200);
  });

  it('resume only continues a PROCESSING batch: previews, finished and discarded batches are refused', async () => {
    const { svc, st, batchId } = await previewed(2);
    await expect(svc.resume(batchId, 'admin')).rejects.toThrow(/cannot be resumed from status PREVIEWED/);
    await svc.confirm(batchId, 'admin');
    await expect(svc.resume(batchId, 'admin')).rejects.toThrow(/cannot be resumed from status COMPLETED/);
    await expect(svc.resume('missing', 'admin')).rejects.toThrow(/not found/);
    expect(st.orders).toHaveLength(2);
  });

  it('resume imports only waiting rows: failed rows are left for an explicit retry, and attempts do not change', async () => {
    const env = await previewed(230);
    const { svc, st, prisma, batchId } = env;
    const f = failing(prisma, ['oldshop:7005']);
    await svc.confirm(batchId, 'admin'); // 200 rows incl. the failing one
    expect(rowOf(st, '7005').status).toBe('FAILED');
    const attempts = rowOf(st, '7005').attempts;
    f.heal();
    const out = await svc.resume(batchId, 'admin');
    expect(out.processedThisCall).toBe(30);
    expect(rowOf(st, '7005').status).toBe('FAILED');
    expect(rowOf(st, '7005').attempts).toBe(attempts);
    expect(out.batch.status).toBe('COMPLETED_WITH_ERRORS');
    expect(out.batch.recovery.state).toBe('PARTIALLY_COMPLETED');
    expect(st.orders).toHaveLength(229);
  });

  it('an order that already exists is never recreated: a stranded row is settled as DUPLICATE', async () => {
    const { svc, st, batchId } = await previewed(3);
    await svc.confirm(batchId, 'admin');
    expect(st.orders).toHaveLength(3);
    // simulate an interruption that left a row unsettled although its order exists (e.g. restored / older data)
    const r = rowOf(st, '7001');
    r.status = 'VALID'; r.orderId = null;
    Object.assign(st.batches[0], { status: 'PROCESSING', lockedAt: STALE(), validRows: 1, importedRows: 2 });
    const out = await svc.resume(batchId, 'admin');
    expect(st.orders).toHaveLength(3);
    expect(new Set(st.orders.map((o: any) => o.externalOrderId)).size).toBe(3);
    expect(rowOf(st, '7001').status).toBe('DUPLICATE');
    expect(out.batch.status).toBe('COMPLETED');
    expect(out.batch.duplicateRows).toBe(1);
  });

  it('a batch whose waiting rows were all settled elsewhere is settled by resume (counters re-read, status corrected)', async () => {
    const { svc, st, batchId } = await previewed(2);
    await svc.confirm(batchId, 'admin');
    Object.assign(st.batches[0], { status: 'PROCESSING', lockedAt: STALE(), validRows: 5, importedRows: 0, completedAt: null }); // stale counters
    const out = await svc.resume(batchId, 'admin');
    expect(out.processedThisCall).toBe(0);
    expect(out.batch).toMatchObject({ status: 'COMPLETED', validRows: 0, importedRows: 2 });
  });

  it('history is preserved: the first confirmation time survives a resume', async () => {
    const { svc, st, batchId } = await previewed(230);
    await svc.confirm(batchId, 'admin');
    const first = st.batches[0].confirmedAt;
    expect(first).toBeTruthy();
    await new Promise((r) => setTimeout(r, 5));
    await svc.resume(batchId, 'admin');
    expect(st.batches[0].confirmedAt).toBe(first);
  });
});

describe('08C failed row recovery', () => {
  async function twoFailures() {
    const env = await previewed(4);
    const f = failing(env.prisma, ['oldshop:7001', 'oldshop:7002']);
    await env.svc.confirm(env.batchId, 'admin');
    return { ...env, f };
  }

  it('shows a clear, safe reason per failed row and whether it can be retried', async () => {
    const { svc, st, batchId } = await twoFailures();
    expect(st.batches[0].status).toBe('COMPLETED_WITH_ERRORS');
    const rows = await svc.getRows(batchId, { status: 'FAILED' }, 'admin');
    expect(rows.items).toHaveLength(2);
    for (const r of rows.items) {
      expect(r.errors).toEqual(['Unexpected error while importing this row']);
      expect(r.retryable).toBe(true);
      expect(r.retryBlockedReason).toBeNull();
      expect(r.attempts).toBeGreaterThan(0);
    }
    const imported = (await svc.getRows(batchId, { status: 'IMPORTED' }, 'admin')).items[0];
    expect(imported.retryable).toBe(false);
    expect(imported.retryBlockedReason).toMatch(/Only a failed row/);
    expect(JSON.stringify(rows)).not.toMatch(/Zed|zed\.privacy|db down/);
  });

  it('retries ONE failed row: imported rows and the other failed row are untouched; the batch state stays accurate', async () => {
    const { svc, st, batchId, f } = await twoFailures();
    f.heal();
    const imported = st.orders.map((o: any) => o.id);
    const otherAttempts = rowOf(st, '7002').attempts;
    const target = rowOf(st, '7001');
    const out = await svc.retryRow(batchId, target.id, 'admin');
    expect(out.processedThisCall).toBe(1);
    expect(out.row.status).toBe('IMPORTED');
    expect(out.row.orderNumber).toBeTruthy();
    expect(st.orders).toHaveLength(3);
    expect(st.orders.slice(0, 2).map((o: any) => o.id)).toEqual(imported); // existing orders untouched
    expect(rowOf(st, '7002').status).toBe('FAILED');
    expect(rowOf(st, '7002').attempts).toBe(otherAttempts);
    expect(out.batch).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', importedRows: 3, failedRows: 1 });
    expect(out.batch.recovery.state).toBe('PARTIALLY_COMPLETED');
    // the last failed row completes the batch
    const out2 = await svc.retryRow(batchId, rowOf(st, '7002').id, 'admin');
    expect(out2.batch).toMatchObject({ status: 'COMPLETED', importedRows: 4, failedRows: 0 });
    expect(st.audits.filter((a: any) => a.action === 'historical_import.retry_row')).toHaveLength(2);
  });

  it('a row that fails again stays FAILED with a counted attempt and a safe message', async () => {
    const { svc, st, batchId } = await twoFailures();
    const t = rowOf(st, '7001');
    const attemptsBefore = t.attempts;
    const out = await svc.retryRow(batchId, t.id, 'admin');
    expect(out.row.status).toBe('FAILED');
    expect(out.row.attempts).toBeGreaterThan(attemptsBefore);
    expect(out.row.errors).toEqual(['Unexpected error while importing this row']);
    expect(out.batch.status).toBe('COMPLETED_WITH_ERRORS');
    expect(st.orders).toHaveLength(2);
    expect(JSON.stringify(st.audits)).not.toMatch(/Zed|zed\.privacy|db down/);
  });

  it('only eligible rows are retried: imported, duplicate, unknown, foreign and scrubbed rows are refused', async () => {
    const { svc, st, batchId } = await twoFailures();
    const imported = st.rows.find((r: any) => r.status === 'IMPORTED');
    await expect(svc.retryRow(batchId, imported.id, 'admin')).rejects.toThrow(/Only a failed row/);
    await expect(svc.retryRow(batchId, 'nope', 'admin')).rejects.toThrow(/Row not found in this batch/);
    const second = await svc.preview(file(ordersFile(1)), JSON.stringify({ sourceKey: 'othershop' }), 'admin'); // a row of ANOTHER batch
    const foreign = st.rows.find((r: any) => r.batchId === second.batch.id);
    await expect(svc.retryRow(batchId, foreign.id, 'admin')).rejects.toThrow(/Row not found in this batch/);
    const t = rowOf(st, '7001');
    t.payloadScrubbedAt = new Date();
    await expect(svc.retryRow(batchId, t.id, 'admin')).rejects.toThrow(/retention policy/);
    t.payloadScrubbedAt = null; t.normalized = null;
    await expect(svc.retryRow(batchId, t.id, 'admin')).rejects.toThrow(/no validated data/);
    expect(st.orders).toHaveLength(2);
  });

  it('retry never duplicates: a failed row whose order exists meanwhile becomes DUPLICATE and nothing is written', async () => {
    const { svc, st, batchId, f } = await twoFailures();
    f.heal();
    const t = rowOf(st, '7001');
    st.orders.push({ id: 'ox', orderNumber: 'ZZ-1', importSource: 'bikubuy-historical-import', externalOrderId: 'oldshop:7001' }); // created by someone else
    const out = await svc.retryRow(batchId, t.id, 'admin');
    expect(out.row.status).toBe('DUPLICATE');
    expect(st.orders.filter((o: any) => o.externalOrderId === 'oldshop:7001')).toHaveLength(1);
  });

  it('concurrent retries cannot both run: a held lease refuses the second, and two simultaneous requests import once', async () => {
    const { svc, st, batchId, f } = await twoFailures();
    f.heal();
    const t = rowOf(st, '7001');
    st.batches[0].lockedAt = new Date(); // a run is active
    await expect(svc.retryRow(batchId, t.id, 'admin')).rejects.toThrow(/already being processed/);
    await expect(svc.retryFailed(batchId, 'admin')).rejects.toThrow(/already being processed/);
    st.batches[0].lockedAt = null;
    const settled = await Promise.allSettled([svc.retryRow(batchId, t.id, 'admin'), svc.retryRow(batchId, t.id, 'admin')]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((s) => s.status === 'rejected')).toHaveLength(1);
    expect(st.orders.filter((o: any) => o.externalOrderId === 'oldshop:7001')).toHaveLength(1);
  });

  it('retry-all still retries every failed row and never touches imported rows', async () => {
    const { svc, st, batchId, f } = await twoFailures();
    f.heal();
    const out = await svc.retryFailed(batchId, 'admin');
    expect(out.batch.status).toBe('COMPLETED');
    expect(st.orders).toHaveLength(4);
    expect(new Set(st.orders.map((o: any) => o.externalOrderId)).size).toBe(4);
  });

  it('retry is refused when nothing failed or the batch is not in a retryable state', async () => {
    const { svc, batchId } = await previewed(2);
    await expect(svc.retryRow(batchId, 'x', 'admin')).rejects.toThrow(/Row not found/);
    await svc.confirm(batchId, 'admin');
    await expect(svc.retryFailed(batchId, 'admin')).rejects.toThrow(/cannot be retried from status COMPLETED/);
  });
});

describe('08C batch state accuracy and transitions', () => {
  it('derives pending / interrupted / partially completed / failed / completed / discarded from real data', async () => {
    const a = await previewed(2);
    expect((await a.svc.getBatch(a.batchId, 'admin')).recovery.state).toBe('PENDING');
    await a.svc.confirm(a.batchId, 'admin');
    expect((await a.svc.getBatch(a.batchId, 'admin')).recovery.state).toBe('COMPLETED');

    const b = await previewed(2);
    failing(b.prisma, ['oldshop:7000', 'oldshop:7001']);
    await b.svc.confirm(b.batchId, 'admin');
    const allFailed = await b.svc.getBatch(b.batchId, 'admin');
    expect(allFailed.status).toBe('COMPLETED_WITH_ERRORS');
    expect(allFailed.recovery.state).toBe('FAILED'); // nothing imported

    const c = await previewed(2);
    await c.svc.cancelPreview(c.batchId, 'admin');
    expect((await c.svc.getBatch(c.batchId, 'admin')).recovery.state).toBe('DISCARDED');
  });

  it('every batch read reports counts, progress and which actions are allowed (and why not)', async () => {
    const { svc, st, batchId } = await previewed(230);
    const p = await svc.getBatch(batchId, 'admin');
    expect(p.recovery.actions).toMatchObject({ confirm: true, resume: false, retryFailed: false, retryRow: false, discard: true });
    expect(p.recovery.blocked.resume).toMatch(/Only an interrupted batch/);
    await svc.confirm(batchId, 'admin');
    const mid = await svc.getBatch(batchId, 'admin');
    expect(mid.recovery.counts).toMatchObject({ total: 230, pending: 30, imported: 200, failed: 0 });
    expect(mid.recovery.progressPercent).toBe(87);
    expect(mid.recovery.actions).toMatchObject({ confirm: false, resume: true, discard: true });
    expect(mid.recovery.blocked.confirm).toMatch(/Only a preview/);
    const list = await svc.listBatches(1, 20, 'admin');
    expect(list.items[0].recovery.state).toBe('INTERRUPTED');
    expect(st.orders).toHaveLength(200);
  });

  it('finish never reopens or overwrites a batch that was discarded while a run was in flight', async () => {
    const { svc, st, batchId } = await previewed(2);
    const lease = new Date();
    Object.assign(st.batches[0], { status: 'CANCELLED', lockedAt: lease });
    await (svc as any).finish(batchId, lease);
    expect(st.batches[0].status).toBe('CANCELLED');
  });

  it('confirm cannot be used to resume or retry a finished batch (invalid transitions stay refused)', async () => {
    const { svc, batchId } = await previewed(2);
    await svc.confirm(batchId, 'admin');
    await expect(svc.confirm(batchId, 'admin')).rejects.toThrow(/cannot be confirmed from status COMPLETED/);
  });
});

describe('08C discard', () => {
  it('a plain preview is discarded without any body (08B behaviour) and imports nothing', async () => {
    const { svc, st, batchId } = await previewed(3);
    const out = await svc.cancelPreview(batchId, 'admin');
    expect(out.status).toBe('CANCELLED');
    expect(st.orders).toHaveLength(0);
    expect(st.audits.some((a: any) => a.action === 'historical_import.cancel')).toBe(true);
    await expect(svc.cancelPreview(batchId, 'admin')).rejects.toThrow(/Only a historical batch/);
  });

  it('discarding an interrupted batch needs explicit confirmation, keeps imported orders and abandons the rest', async () => {
    const { svc, st, batchId } = await previewed(230);
    await svc.confirm(batchId, 'admin');
    await expect(svc.cancelPreview(batchId, 'admin')).rejects.toThrow(/confirm: true/);
    await expect(svc.cancelPreview(batchId, 'admin', { confirm: false })).rejects.toThrow(/confirm: true/);
    expect(st.batches[0].status).toBe('PROCESSING');
    const out = await svc.cancelPreview(batchId, 'admin', { confirm: true });
    expect(out.status).toBe('CANCELLED');
    expect(out.recovery.state).toBe('DISCARDED');
    expect(out).toMatchObject({ importedRows: 200, validRows: 30 }); // counters re-read from the rows
    expect(st.orders).toHaveLength(200); // history is never deleted
    expect(st.audits.find((a: any) => a.action === 'historical_import.discard')).toMatchObject({ before: { status: 'PROCESSING', state: 'INTERRUPTED' }, after: { imported: 200, abandonedPending: 30 } });
    // the abandoned rows can never be imported afterwards
    await expect(svc.resume(batchId, 'admin')).rejects.toThrow(/cannot be resumed from status CANCELLED/);
    await expect(svc.confirm(batchId, 'admin')).rejects.toThrow(/cannot be confirmed from status CANCELLED/);
    await expect(svc.retryFailed(batchId, 'admin')).rejects.toThrow(/cannot be retried from status CANCELLED/);
    expect(st.orders).toHaveLength(200);
  });

  it('a batch that is running (live lease), finished, or finished with errors cannot be discarded', async () => {
    const live = await previewed(230);
    await live.svc.confirm(live.batchId, 'admin');
    live.st.batches[0].lockedAt = new Date();
    await expect(live.svc.cancelPreview(live.batchId, 'admin', { confirm: true })).rejects.toThrow(/being processed right now/);
    expect(live.st.batches[0].status).toBe('PROCESSING');

    const done = await previewed(2);
    await done.svc.confirm(done.batchId, 'admin');
    await expect(done.svc.cancelPreview(done.batchId, 'admin', { confirm: true })).rejects.toThrow(/Only a historical batch/);

    const bad = await previewed(2);
    failing(bad.prisma, ['oldshop:7000']);
    await bad.svc.confirm(bad.batchId, 'admin');
    await expect(bad.svc.cancelPreview(bad.batchId, 'admin', { confirm: true })).rejects.toThrow(/Only a historical batch/);
    expect(bad.st.batches[0].status).toBe('COMPLETED_WITH_ERRORS');
  });

  it('discarding a crashed batch clears its stale lease so the dead run cannot keep importing', async () => {
    const { svc, st, batchId } = await previewed(230);
    await svc.confirm(batchId, 'admin');
    st.batches[0].lockedAt = STALE();
    await svc.cancelPreview(batchId, 'admin', { confirm: true });
    expect(st.batches[0].lockedAt).toBeNull();
    expect(st.batches[0].status).toBe('CANCELLED');
  });
});

describe('08C authorization, privacy and safety', () => {
  it('resume, row retry and discard all require orders.import', async () => {
    const { svc, batchId } = await previewed(2);
    await expect(svc.resume(batchId, 'nobody')).rejects.toThrow(/requires/);
    await expect(svc.retryRow(batchId, 'r', 'nobody')).rejects.toThrow(/requires/);
    await expect(svc.cancelPreview(batchId, 'nobody', { confirm: true })).rejects.toThrow(/requires/);
    await expect(svc.getBatch(batchId, undefined)).rejects.toThrow(/requires/);
  });

  it('error and warning messages never expose customer e-mails or phone numbers', async () => {
    const { svc, st, batchId } = await previewed(2);
    st.rows[0].status = 'FAILED';
    st.rows[0].errors = ['Contact zed.privacy@example.com or 01711111111 or +8801811111111 about order LEG-20230418-0001'];
    const r = (await svc.getRows(batchId, { status: 'FAILED' }, 'admin')).items[0];
    expect(r.errors![0]).toBe('Contact [e-mail hidden] or [phone hidden] or [phone hidden] about order LEG-20230418-0001');
    expect(JSON.stringify(await svc.getRows(batchId, {}, 'admin'))).not.toMatch(/Zed|zed\.privacy|01711111111/);
  });

  it('recovery touches only import rows/batches and historical orders: no stock, payment, notification, e-mail or courier model is used', async () => {
    const env = await previewed(230);
    const touched = new Set<string>();
    (env.svc as any).prisma = new Proxy(env.prisma, { get: (t: any, k: any) => { touched.add(String(k)); return t[k]; } });
    const f = failing(env.prisma, ['oldshop:7003']);
    await env.svc.confirm(env.batchId, 'admin');
    f.heal();
    env.st.batches[0].lockedAt = STALE();
    await env.svc.resume(env.batchId, 'admin');
    await env.svc.retryRow(env.batchId, rowOf(env.st, '7003').id, 'admin');
    expect([...touched].filter((m) => !['orderImportBatch', 'orderImportRow', 'order', 'productVariation', 'product', 'user', 'orderEvent', '$transaction'].includes(m))).toEqual([]);
    expect(env.st.orders).toHaveLength(230);
    expect(env.st.orders.every((o: any) => o.importSource === 'bikubuy-historical-import')).toBe(true);
    expect(env.st.events.every((e: any) => e.type === 'IMPORTED')).toBe(true);
  });

  it('harness constants match the real services (the offline stubs cannot drift)', () => {
    const read = (p: string) => readFileSync(new URL(p, `file://${process.cwd()}/src/modules/orders/historical-import/`), 'utf8');
    const imp = read('../import/order-import.service.ts');
    expect(imp).toMatch(/IMPORT_LOCK_LEASE_MS = 5 \* 60 \* 1000/);
    expect(imp).toMatch(/IMPORT_ROWS_PER_CALL = 200/);
    const ret = read('../import/order-import-retention.service.ts');
    expect(ret).toMatch(/IMPORT_RETENTION_COMPLETED_DAYS = 90/);
    expect(ret).toMatch(/IMPORT_RETENTION_PREVIEW_DAYS = 30/);
    expect(typeof HistoricalOrderImportService).toBe('function');
  });
});
