/* eslint-disable @typescript-eslint/no-explicit-any */
import { OrderImportService } from './order-import.service';

// MOCKED-PRISMA UNIT TESTS (control flow only; real row-level locking / unique indexes need a database).
function make(beat: { count: number }) {
  const tx: any = {
    orderImportRow: { updateMany: jest.fn(async () => ({ count: 1 })), update: jest.fn() },
    order: { findFirst: jest.fn(async () => null), create: jest.fn(async () => ({ id: 'o1' })) },
    productVariation: { findMany: jest.fn(async () => []) },
    productStore: { findMany: jest.fn(async () => []) },
    $queryRaw: jest.fn(async () => []),
    $executeRaw: jest.fn(),
  };
  const row = { id: 'r1', rowNumber: 2, status: 'VALID', normalized: null }; // no data -> marked FAILED without touching stock
  let served = false;
  const prisma: any = {
    orderImportBatch: {
      // claim wins; later calls are the heartbeat (the conditional lockedAt update) and getBatch's reads
      updateMany: jest.fn(async (a: any) => (a.where.lockedAt && a.where.lockedAt instanceof Date ? beat : { count: 1 })),
      findUnique: jest.fn(async () => ({ status: 'PROCESSING' })),
      findUniqueOrThrow: jest.fn(async () => ({ id: 'b1', source: 'S', status: 'PROCESSING', totalRows: 1 })),
      update: jest.fn(),
    },
    orderImportRow: {
      findMany: jest.fn(async () => (served ? [] : ((served = true), [row]))),
      groupBy: jest.fn(async () => []),
      count: jest.fn(async () => 0), // 11DH: scrubbed-payload pre-check
      update: jest.fn(),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn((fn: any) => fn(tx)),
  };
  const svc = new OrderImportService(prisma, { userHasPermission: jest.fn(async () => true) } as any, { record: jest.fn() } as any);
  (svc as any).getBatch = jest.fn(async () => ({ id: 'b1', status: 'PROCESSING', importedRows: 0, failedRows: 0 }));
  return { svc, prisma };
}

describe('order import: lease ownership', () => {
  // 11DH: the batch is settled by a lease-guarded updateMany (where lockedAt = the lease this request owns), not a bare update
  const settleCalls = (prisma: any) => prisma.orderImportBatch.updateMany.mock.calls.filter((c: any[]) => c[0].data?.lockedAt === null);
  it('the owner settles the batch (finish) and releases the lock', async () => {
    const { svc, prisma } = make({ count: 1 });
    await svc.confirm('b1', 'u1');
    expect(settleCalls(prisma)).toHaveLength(1);
    expect(settleCalls(prisma)[0][0].where.lockedAt instanceof Date).toBe(true);
    expect(prisma.orderImportBatch.update).not.toHaveBeenCalled();
  });
  it('a request whose lease was taken over stops and does NOT settle the batch or clear the new owner\'s lock', async () => {
    const { svc, prisma } = make({ count: 0 });
    await svc.confirm('b1', 'u1');
    expect(settleCalls(prisma)).toHaveLength(0);
  });
  it('a row error never reaches the batch / audit as SQL, stack or contact data', async () => {
    const { svc, prisma } = make({ count: 1 });
    await svc.confirm('b1', 'u1');
    const written = JSON.stringify([...prisma.orderImportRow.update.mock.calls, ...prisma.orderImportRow.updateMany.mock.calls]);
    expect(written).not.toMatch(/prisma|at .*\.ts|SELECT|INSERT|stack/i);
  });
});
