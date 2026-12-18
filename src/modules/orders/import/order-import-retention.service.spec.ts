/* eslint-disable @typescript-eslint/no-explicit-any */
import { OrderImportRetentionService, IMPORT_RETENTION_COMPLETED_DAYS, IMPORT_RETENTION_PREVIEW_DAYS } from './order-import-retention.service';
import { Prisma } from '@prisma/client';

// The SQL is captured, not executed (no database here): these tests prove the policy encoded in the statement (which batches,
// which columns, bounded, skip-locked, advisory lock) and the loop / lock behaviour of the service. Whether PostgreSQL accepts
// and executes the statement still has to be verified on a real database (see the audit report).
const DAY = 86_400_000;
const text = (q: Prisma.Sql): string => q.sql;

function build(opts: { locked?: boolean; counts?: number[] } = {}) {
  const counts = [...(opts.counts ?? [0])];
  const exec = jest.fn(async (_query: Prisma.Sql) => counts.shift() ?? 0);
  const tx: any = {
    $queryRaw: jest.fn(async () => [{ locked: opts.locked ?? true }]),
    $executeRaw: exec,
  };
  const prisma: any = { $transaction: jest.fn(async (fn: any, o: any) => fn(tx)) };
  return { svc: new OrderImportRetentionService(prisma), tx, exec, prisma };
}

describe('order-import payload retention', () => {
  it('defaults: completed batches 90 days, unconfirmed / discarded previews 30 days', () => {
    expect(IMPORT_RETENTION_COMPLETED_DAYS).toBe(90);
    expect(IMPORT_RETENTION_PREVIEW_DAYS).toBe(30);
  });

  it('the statement only scrubs payload columns of finished / abandoned batches, never PROCESSING, and deletes nothing', async () => {
    const { svc, exec } = build({ counts: [3] });
    const now = new Date('2027-06-01T00:00:00Z');
    expect(await svc.scrubExpired(now)).toBe(3);
    const q = exec.mock.calls[0][0];
    const sql = text(q);
    expect(sql).toMatch(/SET "raw" = '\{\}'::jsonb, "normalized" = NULL, "payloadScrubbedAt"/);
    expect(sql).toMatch(/b\."status" IN \('COMPLETED', 'COMPLETED_WITH_ERRORS'\)/);
    expect(sql).toMatch(/b\."status" IN \('PREVIEWED', 'CANCELLED'\)/);
    expect(sql).not.toMatch(/PROCESSING/);
    expect(sql).not.toMatch(/DELETE/i);
    // what must survive: nothing but raw / normalized / payloadScrubbedAt is assigned
    const assigned = sql.match(/SET (.*?) WHERE/s)![1];
    expect(assigned).not.toMatch(/"errors"|"orderId"|"externalOrderId"|"status"|"rowNumber"/);
    // repeatable: rows already scrubbed are skipped
    expect(sql).toMatch(/"payloadScrubbedAt" IS NULL/);
    // bounded + concurrency-safe
    expect(sql).toMatch(/LIMIT/);
    expect(sql).toMatch(/FOR UPDATE OF r2 SKIP LOCKED/);
    // cut-off dates are bound parameters: now - 90 d (completed) and now - 30 d (previews)
    const dates = (q.values as any[]).filter((v) => v instanceof Date).map((d: Date) => d.getTime());
    expect(dates).toContain(now.getTime() - 90 * DAY);
    expect(dates).toContain(now.getTime() - 30 * DAY);
  });

  it('another instance holds the advisory lock -> nothing is touched', async () => {
    const { svc, exec } = build({ locked: false });
    expect(await svc.scrubExpired()).toBe(0);
    expect(exec).not.toHaveBeenCalled();
  });

  it('is bounded per run: full batches continue, a short batch stops, and the loop has a hard cap', async () => {
    const a = build({ counts: [500, 500, 12] });
    expect(await a.svc.scrubExpired()).toBe(1012);
    expect(a.exec).toHaveBeenCalledTimes(3);
    const b = build({ counts: Array(100).fill(500) });
    expect(await b.svc.scrubExpired()).toBe(500 * 20); // MAX_LOOPS, the next run continues
    expect(b.exec).toHaveBeenCalledTimes(20);
  });

  it('is repeatable: a second run with nothing left scrubs 0', async () => {
    const { svc } = build({ counts: [7, 0] });
    expect(await svc.scrubExpired()).toBe(7);
    expect(await svc.scrubExpired()).toBe(0);
  });

  it('a failed run is logged by class only (no row content / SQL) through the real timer path, and the job is re-armed', async () => {
    const prisma: any = { $transaction: jest.fn(async () => { throw new Error('duplicate key ... Row (name=Rahim, phone=017...)'); }) };
    const svc = new OrderImportRetentionService(prisma);
    const logged: string[] = [];
    (svc as any).logger = { error: (m: string) => logged.push(m) };
    const rearmed: number[] = [];
    (svc as any).schedule = ((orig) => function (this: any, ms: number) {
      if (rearmed.length) { rearmed.push(ms); return; } // stop after the first re-arm
      rearmed.push(ms);
      return orig.call(this, 0);
    })((OrderImportRetentionService.prototype as any).schedule);
    (svc as any).schedule(0);
    await new Promise((r) => setTimeout(r, 50));
    svc.onApplicationShutdown();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toBe('order-import retention failed: Error');
    expect(logged.join(' ')).not.toMatch(/Rahim|017|duplicate key/);
    expect(rearmed.length).toBeGreaterThanOrEqual(2); // re-armed after the failure
  });
});
