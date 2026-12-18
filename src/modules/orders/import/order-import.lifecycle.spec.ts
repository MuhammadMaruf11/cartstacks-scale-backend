/* eslint-disable @typescript-eslint/no-explicit-any */
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { OrderImportService, IMPORT_LOCK_LEASE_MS, IMPORT_PERMISSION } from './order-import.service';
import { IMPORT_RETENTION_COMPLETED_DAYS, IMPORT_RETENTION_PREVIEW_DAYS } from './order-import-retention.service';

// PHASE 11DH - regression tests for the import BATCH LIFECYCLE and PERMISSION enforcement in the service.
// MOCKED-PRISMA UNIT TESTS: they prove which statuses may be claimed, what is written and what is refused. They do NOT
// prove real PostgreSQL behaviour (atomic compare-and-swap, row locks, transaction rollback).

function make(o: { allowed?: boolean; claim?: number; batchState?: any; scrubbed?: number; heartbeat?: number; settle?: number; rowsError?: Error } = {}) {
  const tx: any = {
    orderImportRow: { updateMany: jest.fn(async () => ({ count: 1 })), update: jest.fn() },
    order: { findFirst: jest.fn(async () => null), create: jest.fn(async () => ({ id: 'o1' })) },
    productVariation: { findMany: jest.fn(async () => []) },
    productStore: { findMany: jest.fn(async () => []) },
    $queryRaw: jest.fn(async () => []),
    $executeRaw: jest.fn(),
  };
  let served = false;
  const batchUpdateMany = jest.fn(async (a: any) => {
    if (a.data?.lockedAt === null) return { count: o.settle ?? 1 }; // settle (finish)
    if (a.where?.lockedAt instanceof Date) return { count: o.heartbeat ?? 1 }; // heartbeat
    if (a.data?.status === 'CANCELLED') return { count: o.claim ?? 1 }; // discard
    return { count: o.claim ?? 1 }; // claim
  });
  const prisma: any = {
    orderImportBatch: {
      updateMany: batchUpdateMany,
      findUnique: jest.fn(async () => (o.batchState === null ? null : (o.batchState ?? { status: 'PROCESSING', validRows: 1 }))),
      findUniqueOrThrow: jest.fn(async () => ({ id: 'b1', source: 'S', adapter: 'generic-v1', status: 'PROCESSING' })),
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
      update: jest.fn(),
    },
    orderImportRow: {
      findMany: jest.fn(async () => {
        if (o.rowsError) throw o.rowsError;
        return served ? [] : ((served = true), [{ id: 'r1', rowNumber: 2, status: 'VALID', normalized: null }]);
      }),
      count: jest.fn(async () => o.scrubbed ?? 0),
      groupBy: jest.fn(async () => []),
      update: jest.fn(),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn((fn: any) => fn(tx)),
  };
  const permissions: any = { userHasPermission: jest.fn(async () => o.allowed ?? true) };
  const audit: any = { record: jest.fn() };
  const svc = new OrderImportService(prisma, permissions, audit);
  return { svc, prisma, permissions, audit, tx, batchUpdateMany };
}
const touchedDb = (p: any) =>
  [p.orderImportBatch.updateMany, p.orderImportBatch.findUnique, p.orderImportBatch.findMany, p.orderImportBatch.count,
    p.orderImportRow.findMany, p.orderImportRow.count, p.orderImportRow.updateMany, p.$transaction].some((f: any) => f.mock.calls.length > 0);

describe('order import service: permission is checked first on EVERY entry point (11DH)', () => {
  const calls: [string, (s: OrderImportService) => Promise<unknown>][] = [
    ['preview', (s) => s.preview({ originalname: 'a.csv', buffer: Buffer.from('x') }, 'generic-v1', 'Shop X', 'u1')],
    ['listBatches', (s) => s.listBatches(1, 10, 'u1')],
    ['getBatch', (s) => s.getBatch('b1', 'u1')],
    ['getRows', (s) => s.getRows('b1', {}, 'u1')],
    ['cancelPreview (discard)', (s) => s.cancelPreview('b1', 'u1')],
    ['confirm', (s) => s.confirm('b1', 'u1')],
    ['retryFailed', (s) => s.retryFailed('b1', 'u1')],
  ];
  it.each(calls.map((c) => c[0]))('%s without orders.import is Forbidden and the database is never touched', async (name) => {
    const fn = calls.find((c) => c[0] === name)![1];
    const h = make({ allowed: false });
    await expect(fn(h.svc)).rejects.toBeInstanceOf(ForbiddenException);
    expect(touchedDb(h.prisma)).toBe(false);
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('asks for exactly the orders.import key, for the acting user', async () => {
    const h = make();
    await h.svc.getBatch('b1', 'user-7');
    expect(h.permissions.userHasPermission).toHaveBeenCalledWith('user-7', IMPORT_PERMISSION);
    expect(IMPORT_PERMISSION).toBe('orders.import');
  });

  it('a missing actor id is Forbidden, not "allowed by default"', async () => {
    const h = make();
    await expect(h.svc.getBatch('b1', undefined)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(h.svc.cancelPreview('b1', undefined as any)).rejects.toBeInstanceOf(ForbiddenException);
    expect(h.permissions.userHasPermission).not.toHaveBeenCalled();
  });

  it('an unknown batch id is NotFound for get', async () => {
    const h = make({ batchState: null });
    await expect(h.svc.getBatch('nope', 'u1')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('order import batch transitions: which statuses may be claimed (11DH)', () => {
  const claimWhere = (h: any) => h.batchUpdateMany.mock.calls[0][0].where;
  // 11DH-2: the claim is { id, validRows?, AND: [ { OR: statusGate }, { OR: lockGate } ] }
  const statusGate = (h: any) => claimWhere(h).AND[0].OR;

  it('confirm may claim ONLY PREVIEWED or PROCESSING, and only a batch with ready rows', async () => {
    const h = make();
    await h.svc.confirm('b1', 'u1');
    expect(statusGate(h).map((g: any) => g.status)).toEqual(['PROCESSING', 'PREVIEWED']);
    expect(claimWhere(h).validRows).toEqual({ gt: 0 });
    expect(h.batchUpdateMany.mock.calls[0][0].data).toMatchObject({ status: 'PROCESSING' });
  });

  it('retry may claim ONLY COMPLETED_WITH_ERRORS or PROCESSING (never PREVIEWED, COMPLETED or CANCELLED)', async () => {
    const h = make();
    await h.svc.retryFailed('b1', 'u1');
    expect(statusGate(h).map((g: any) => g.status)).toEqual(['PROCESSING', 'COMPLETED_WITH_ERRORS']);
    expect(claimWhere(h).validRows).toBeUndefined();
  });

  it.each(['CANCELLED', 'COMPLETED', 'COMPLETED_WITH_ERRORS'])('confirm of a %s batch is a Conflict naming the status, and no row is touched', async (status) => {
    const h = make({ claim: 0, batchState: { status, validRows: 3 } });
    await expect(h.svc.confirm('b1', 'u1')).rejects.toThrow(`cannot be confirmed from status ${status}`);
    expect(h.prisma.orderImportRow.findMany).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it.each(['PREVIEWED', 'COMPLETED', 'CANCELLED'])('retry of a %s batch is a Conflict naming the status', async (status) => {
    const h = make({ claim: 0, batchState: { status, validRows: 3 } });
    await expect(h.svc.retryFailed('b1', 'u1')).rejects.toThrow(`cannot be retried from status ${status}`);
    expect(h.prisma.orderImportRow.findMany).not.toHaveBeenCalled();
  });

  it('a batch being processed by another request is a Conflict ("already being processed")', async () => {
    const h = make({ claim: 0, batchState: { status: 'PROCESSING', validRows: 3 } });
    await expect(h.svc.confirm('b1', 'u1')).rejects.toThrow('already being processed');
  });

  it('an unknown batch id is NotFound for confirm and retry', async () => {
    await expect(make({ claim: 0, batchState: null }).svc.confirm('x', 'u1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(make({ claim: 0, batchState: null }).svc.retryFailed('x', 'u1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a PREVIEWED batch with no ready rows cannot be "completed" by calling confirm: Conflict, nothing changed', async () => {
    const h = make({ claim: 0, batchState: { status: 'PREVIEWED', validRows: 0 } });
    await expect(h.svc.confirm('b1', 'u1')).rejects.toThrow('no rows ready to import');
    expect(h.prisma.orderImportRow.findMany).not.toHaveBeenCalled();
    expect(h.prisma.orderImportBatch.update).not.toHaveBeenCalled();
  });
});

describe('order import discard (11DH)', () => {
  it('discard only moves a PREVIEWED batch to CANCELLED, atomically, and audits it', async () => {
    const h = make();
    await h.svc.cancelPreview('b1', 'u1');
    const a = h.batchUpdateMany.mock.calls[0][0];
    expect(a.where).toEqual({ id: 'b1', adapter: { not: 'historical-legacy-v1' }, status: 'PREVIEWED' });
    expect(a.data).toEqual({ status: 'CANCELLED' });
    expect(h.audit.record).toHaveBeenCalled();
  });
  it('discard of a batch that was confirmed / processing / completed / already discarded is a Conflict, with no audit entry', async () => {
    const h = make({ claim: 0 });
    await expect(h.svc.cancelPreview('b1', 'u1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.audit.record).not.toHaveBeenCalled();
  });
});

describe('order import lease handling (11DH)', () => {
  it('the claim takes a free lock or one older than the lease; a fresh foreign lock blocks it', async () => {
    const h = make();
    const before = Date.now();
    await h.svc.confirm('b1', 'u1');
    const or = h.batchUpdateMany.mock.calls[0][0].where.AND[1].OR;
    expect(or[0]).toEqual({ lockedAt: null });
    const cutoff = or[1].lockedAt.lt.getTime();
    expect(cutoff).toBeGreaterThan(before - IMPORT_LOCK_LEASE_MS - 1000);
    expect(cutoff).toBeLessThan(Date.now() - IMPORT_LOCK_LEASE_MS + 1000);
  });

  it('the batch is settled by the lease owner only: the settle update is guarded by the lease the claim wrote', async () => {
    const h = make();
    await h.svc.confirm('b1', 'u1');
    const calls = h.batchUpdateMany.mock.calls.map((c: any[]) => c[0]);
    const claim = calls[0];
    const settle = calls.find((c: any) => c.data?.lockedAt === null);
    expect(settle.where.id).toBe('b1');
    // no heartbeat moved the lease in this scenario? then the guard must equal the claim's lockedAt, else the last heartbeat
    const beats = calls.filter((c: any) => c.where?.lockedAt instanceof Date && c.data?.lockedAt instanceof Date);
    const expected = beats.length ? beats[beats.length - 1].data.lockedAt : claim.data.lockedAt;
    expect(settle.where.lockedAt.getTime()).toBe(expected.getTime());
  });

  it('error path: a failure while processing does not let a request that lost its lease overwrite the new owner (settle matches nothing, original error still surfaces)', async () => {
    const h = make({ settle: 0, rowsError: new Error('db down') });
    await expect(h.svc.confirm('b1', 'u1')).rejects.toThrow('db down');
    const settle = h.batchUpdateMany.mock.calls.map((c: any[]) => c[0]).find((c: any) => c.data?.lockedAt === null);
    expect(settle.where.lockedAt instanceof Date).toBe(true); // conditional on the lease, never a bare { id }
    expect(h.prisma.orderImportBatch.update).not.toHaveBeenCalled();
  });
});

describe('order import expired / stale batches (11DH)', () => {
  it('confirm of a batch whose uploaded data was scrubbed by retention is refused up front: nothing claimed, no row marked FAILED', async () => {
    const h = make({ scrubbed: 12 });
    await expect(h.svc.confirm('b1', 'u1')).rejects.toThrow('removed by the retention policy');
    expect(h.batchUpdateMany).not.toHaveBeenCalled(); // not even the lease claim
    expect(h.prisma.orderImportRow.findMany).not.toHaveBeenCalled();
    expect(h.prisma.orderImportRow.updateMany).not.toHaveBeenCalled();
    const where = h.prisma.orderImportRow.count.mock.calls[0][0].where;
    expect(where).toMatchObject({ batchId: 'b1', status: { in: ['VALID'] }, payloadScrubbedAt: { not: null } });
  });

  it('retry checks VALID and FAILED rows and is refused the same way', async () => {
    const h = make({ scrubbed: 1 });
    await expect(h.svc.retryFailed('b1', 'u1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.prisma.orderImportRow.count.mock.calls[0][0].where.status).toEqual({ in: ['VALID', 'FAILED'] });
    expect(h.batchUpdateMany).not.toHaveBeenCalled();
  });

  it('a batch whose rows still hold their data is not affected by the check', async () => {
    const h = make({ scrubbed: 0 });
    await h.svc.confirm('b1', 'u1');
    expect(h.batchUpdateMany).toHaveBeenCalled();
  });
});

describe('order import expired batches are refused INSIDE the atomic claim (11DH-2)', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const gate = (h: any) => h.batchUpdateMany.mock.calls[0][0].where.AND[0].OR;

  it('confirm: a PREVIEWED batch is claimable only if created within the preview retention window; PROCESSING has no age condition', async () => {
    const h = make();
    const before = Date.now();
    await h.svc.confirm('b1', 'u1');
    const [processing, previewed] = gate(h);
    expect(processing).toEqual({ status: 'PROCESSING' });
    expect(previewed.status).toBe('PREVIEWED');
    const cutoff = previewed.createdAt.gte.getTime();
    expect(cutoff).toBeGreaterThan(before - IMPORT_RETENTION_PREVIEW_DAYS * DAY - 1000);
    expect(cutoff).toBeLessThan(Date.now() - IMPORT_RETENTION_PREVIEW_DAYS * DAY + 1000);
  });

  it('retry: a COMPLETED_WITH_ERRORS batch is claimable only within the completed retention window (same reference time as the job: completedAt, else updatedAt)', async () => {
    const h = make();
    await h.svc.retryFailed('b1', 'u1');
    const [processing, done] = gate(h);
    expect(processing).toEqual({ status: 'PROCESSING' });
    expect(done.status).toBe('COMPLETED_WITH_ERRORS');
    expect(done.OR[0].completedAt.gte).toBeInstanceOf(Date);
    expect(done.OR[1]).toMatchObject({ completedAt: null });
    expect(done.OR[1].updatedAt.gte).toBeInstanceOf(Date);
    const cutoff = done.OR[0].completedAt.gte.getTime();
    expect(Math.abs(cutoff - (Date.now() - IMPORT_RETENTION_COMPLETED_DAYS * DAY))).toBeLessThan(2000);
  });

  it('the service uses the retention job\'s own constants (30 / 90 days), so the two can never drift apart', () => {
    expect(IMPORT_RETENTION_PREVIEW_DAYS).toBe(30);
    expect(IMPORT_RETENTION_COMPLETED_DAYS).toBe(90);
  });

  it('confirm of an expired PREVIEWED batch (retention job has not run yet) is a Conflict with the retention message, and nothing is processed', async () => {
    const old = new Date(Date.now() - 31 * DAY);
    const h = make({ claim: 0, batchState: { status: 'PREVIEWED', validRows: 4, createdAt: old, completedAt: null, updatedAt: old } });
    await expect(h.svc.confirm('b1', 'u1')).rejects.toThrow('expired');
    expect(h.prisma.orderImportRow.findMany).not.toHaveBeenCalled();
    expect(h.prisma.orderImportRow.updateMany).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('retry of an expired COMPLETED_WITH_ERRORS batch is a Conflict with the retention message (legacy row without completedAt uses updatedAt)', async () => {
    const old = new Date(Date.now() - 91 * DAY);
    const h = make({ claim: 0, batchState: { status: 'COMPLETED_WITH_ERRORS', validRows: 0, createdAt: old, completedAt: null, updatedAt: old } });
    await expect(h.svc.retryFailed('b1', 'u1')).rejects.toThrow('expired');
    expect(h.prisma.orderImportRow.findMany).not.toHaveBeenCalled();
  });

  it('a FRESH batch that merely lost the claim race keeps the ordinary message (not "expired")', async () => {
    const fresh = new Date(Date.now() - 2 * DAY);
    const h = make({ claim: 0, batchState: { status: 'PREVIEWED', validRows: 4, createdAt: fresh, completedAt: null, updatedAt: fresh } });
    const err: any = await h.svc.confirm('b1', 'u1').catch((e: any) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(String(err.message)).not.toContain('expired');
    expect(String(err.message)).toContain('cannot be confirmed from status PREVIEWED');
  });

  it('a PROCESSING batch is never reported as expired, however old', async () => {
    const old = new Date(Date.now() - 400 * DAY);
    const h = make({ claim: 0, batchState: { status: 'PROCESSING', validRows: 4, createdAt: old, completedAt: null, updatedAt: old } });
    await expect(h.svc.confirm('b1', 'u1')).rejects.toThrow('already being processed');
  });
});
