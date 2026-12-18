/* eslint-disable @typescript-eslint/no-explicit-any */
import { ConflictException } from '@nestjs/common';
import { AbandonedCartService } from './abandoned-cart.service';
import { DEFAULT_SETTINGS } from './abandoned-cart.settings';
import { matches } from './abandoned-cart.testkit';
import { slotTable, p2002 } from '../../common/utils/recovery-slot.testkit';

const SETTINGS: any = { ...DEFAULT_SETTINGS, enabled: true };
const emailRow = (id: string, status: string, over: any = {}) => ({ id, recoveryId: 'r1', sequence: Number(id.slice(1)), status, outcomeUnknown: false, ...over });

function build(rows: any[], parent: any = { status: 'ABANDONED' }) {
  const emails = slotTable(rows, 'recoveryId', 'recovery', { r1: parent });
  const rec = (over: any = {}) => ({ id: 'r1', status: 'ABANDONED', emailsSent: 0, emails: parent.emails, ...over });
  const db: any = {
    abandonedCartEmail: { ...emails, updateMany: jest.fn(emails.updateMany), createMany: jest.fn(emails.createMany) },
    abandonedCartRecovery: {
      findUnique: jest.fn(async () => rec()),
      updateMany: jest.fn(async () => ({ count: 1 })),
      findMany: jest.fn(async () => [{ id: 'r1', emails: parent.emails }]),
      createMany: jest.fn(async () => ({ count: 0 })),
    },
    order: { findMany: jest.fn(async () => []), aggregate: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(db)),
  };
  const settings: any = { get: jest.fn(async () => SETTINGS) };
  const audit: any = { record: jest.fn(async () => undefined) };
  return { service: new AbandonedCartService(db, settings, audit), db, emails, parent };
}

describe('10A one safe e-mail slot per recovery', () => {
  it('retry: another e-mail that became UNKNOWN after the pre-read can NOT be bypassed by a stale read', async () => {
    const rows = [emailRow('e1', 'FAILED'), emailRow('e2', 'SENDING')];
    const { service, db } = build(rows);
    const real = db.abandonedCartEmail.findUnique;
    // the pre-read sees NO other e-mail (stale) ...
    db.abandonedCartEmail.findUnique = jest.fn(async (a: any) => ({ ...(await real(a)), recovery: { status: 'ABANDONED', emails: [] } }));
    // ... then e2 turns out FAILED with an UNKNOWN outcome (it may already be delivered)
    rows[1].status = 'FAILED';
    rows[1].outcomeUnknown = true;
    await expect(service.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(rows[0].status).toBe('FAILED'); // not re-queued
  });

  it('retry: the unique index is the backstop — a violation raised by the UPDATE becomes a 409, never a 500', async () => {
    const rows = [emailRow('e1', 'FAILED')];
    const { service, db } = build(rows);
    db.abandonedCartEmail.updateMany = jest.fn(async () => { throw p2002(); });
    await expect(service.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
  });

  it('retry racing a manual send: the manual e-mail lands between the pre-read and the UPDATE -> exactly one blocking row', async () => {
    const rows = [emailRow('e1', 'FAILED', { sequence: 1 })];
    const { service, db, emails } = build(rows);
    const real = db.abandonedCartEmail.findUnique;
    db.abandonedCartEmail.findUnique = jest.fn(async (a: any) => {
      const r = await real(a);
      // pre-read finished with nothing in flight ... the manual send queues its row right now
      await emails.createMany({ data: [{ recoveryId: 'r1', sequence: 2, trigger: 'manual', status: 'PENDING' }], skipDuplicates: true });
      return { ...r, recovery: { status: 'ABANDONED', emails: [] } };
    });
    await expect(service.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(rows.filter((r) => ['PENDING', 'SENDING'].includes(r.status))).toHaveLength(1);
    expect(rows.find((r) => r.id === 'e1')!.status).toBe('FAILED');
  });

  it('retry racing the scheduler: the scheduler slot wins, the retry is refused', async () => {
    const rows = [emailRow('e1', 'FAILED', { sequence: 1 })];
    const { service, db, parent } = build(rows);
    const real = db.abandonedCartEmail.findUnique;
    db.abandonedCartEmail.findUnique = jest.fn(async (a: any) => {
      const r = await real(a);
      await service.scheduleDue({ ...db, abandonedCartRecovery: { ...db.abandonedCartRecovery, findMany: async () => [{ id: 'r1', emails: [{ sequence: 1, status: 'FAILED', outcomeUnknown: false }] }] } }, SETTINGS, new Date());
      return { ...r, recovery: { status: 'ABANDONED', emails: [] } };
    });
    await expect(service.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(parent.emails.filter((r: any) => ['PENDING', 'SENDING'].includes(r.status))).toHaveLength(1);
  });

  it('UNKNOWN outcome blocks EVERY further send: scheduler, manual send and retry', async () => {
    const rows = [emailRow('e1', 'FAILED', { outcomeUnknown: true }), emailRow('e2', 'FAILED')];
    const { service, db, parent } = build(rows);
    // scheduler: creates nothing and stops the timer so the cart is not re-evaluated every tick
    const created = await service.scheduleDue(db, SETTINGS, new Date());
    expect(created).toBe(0);
    expect(db.abandonedCartEmail.createMany).not.toHaveBeenCalled();
    expect(db.abandonedCartRecovery.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { nextEmailAt: null } }));
    // manual send
    await expect(service.queueManualSend('r1', 'a')).rejects.toBeInstanceOf(ConflictException);
    // retry of the other (plain) failed e-mail
    await expect(service.retryEmail('e2', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(parent.emails.map((r: any) => r.status)).toEqual(['FAILED', 'FAILED']);
  });

  it('scheduler: even if its pre-read missed the unknown row, the index refuses the insert (no second slot)', async () => {
    const rows = [emailRow('e1', 'FAILED', { outcomeUnknown: true })];
    const { service, db } = build(rows);
    db.abandonedCartRecovery.findMany = jest.fn(async () => [{ id: 'r1', emails: [] }]); // stale: shows nothing
    const created = await service.scheduleDue(db, SETTINGS, new Date());
    expect(created).toBe(0);
    expect(rows).toHaveLength(1);
  });

  it('no duplicate slot under concurrent requests: two manual sends + a scheduler tick create exactly ONE e-mail', async () => {
    const rows: any[] = [];
    const { service, db } = build(rows);
    db.abandonedCartRecovery.findUnique = jest.fn(async () => ({ id: 'r1', status: 'ABANDONED', emailsSent: 0, emails: [] }));
    const sched = service.scheduleDue({ ...db, abandonedCartRecovery: { ...db.abandonedCartRecovery, findMany: async () => [{ id: 'r1', emails: [] }] } }, SETTINGS, new Date());
    const results = await Promise.allSettled([service.queueManualSend('r1', 'a'), service.queueManualSend('r1', 'b'), sched]);
    expect(rows.filter((r) => r.status === 'PENDING')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'fulfilled' && (r.value as any)?.queued).length + (rows[0].trigger === 'auto' ? 1 : 0)).toBeGreaterThanOrEqual(1);
  });
});

describe('10A attribution & revenue', () => {
  const orderBase = { customerId: 'u1', createdAt: new Date(Date.now() + 60_000), total: 100, status: 'PENDING', paymentStatus: 'UNPAID', items: [{ productId: 'p1' }], createdById: null, importSource: null, sourcePlatform: 'BIKUBUY' };
  function attributionDb(orders: any[]) {
    const recovered = new Set<string>();
    return {
      abandonedCartRecovery: {
        findMany: jest.fn(async () => [{ id: 'r1', customerId: 'u1', itemsSnapshot: [{ productId: 'p1' }], emails: [{ redeemedAt: new Date(Date.now() - 3_600_000) }] }]),
        updateMany: jest.fn(async ({ data }: any) => {
          if (recovered.has(data.recoveredOrderId)) throw p2002(); // UNIQUE(recoveredOrderId)
          recovered.add(data.recoveredOrderId);
          return { count: 1 };
        }),
      },
      abandonedCartEmail: { updateMany: jest.fn(async () => ({ count: 0 })) },
      // evaluates the REAL where the service builds, so the storefront-only filter is what is under test
      order: { findMany: jest.fn(async ({ where }: any) => orders.filter((o) => matches(o, { createdAt: where.createdAt, createdById: where.createdById, importSource: where.importSource, OR: where.OR }))) },
    } as any;
  }
  const svc = () => new AbandonedCartService({} as any, { get: async () => SETTINGS } as any, {} as any);

  it('a storefront order is attributed', async () => {
    const db = attributionDb([{ id: 'o1', ...orderBase }]);
    expect(await svc().attribute(db, SETTINGS, new Date())).toBe(1);
    expect(db.abandonedCartRecovery.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'RECOVERED', recoveredOrderId: 'o1' });
  });
  it('an admin-created order for the same customer/product is NOT credited', async () => {
    const db = attributionDb([{ id: 'o2', ...orderBase, createdById: 'admin1', sourcePlatform: 'BIKUBUY' }]);
    expect(await svc().attribute(db, SETTINGS, new Date())).toBe(0);
  });
  it('an imported order is NOT credited', async () => {
    const db = attributionDb([{ id: 'o3', ...orderBase, createdById: 'admin1', importSource: 'Daraz', sourcePlatform: 'OTHER' }]);
    expect(await svc().attribute(db, SETTINGS, new Date())).toBe(0);
  });
  it('one order can not be attributed twice (UNIQUE recoveredOrderId)', async () => {
    const db = attributionDb([{ id: 'o1', ...orderBase }]);
    const s = svc();
    expect(await s.attribute(db, SETTINGS, new Date())).toBe(1);
    expect(await s.attribute(db, SETTINGS, new Date())).toBe(0);
  });

  it('stats: NET recovered revenue is read live from the linked orders using the shared exclusion rules; the attribution count is untouched', async () => {
    const db: any = {
      abandonedCartRecovery: { count: jest.fn(async () => 3), aggregate: jest.fn() },
      abandonedCartEmail: { count: jest.fn(async () => 0) },
      order: { aggregate: jest.fn(async () => ({ _sum: { total: 250 } })) },
      $queryRaw: jest.fn(async () => [{ n: 0 }]),
    };
    const s = new AbandonedCartService(db, { get: async () => SETTINGS } as any, {} as any);
    (s as any).countRecoverable = async () => 0;
    const out: any = await s.stats({});
    const where = db.order.aggregate.mock.calls[0][0].where;
    expect(where.status.notIn).toEqual(['CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY']);
    expect(where.paymentStatus.notIn).toEqual(['FAILED', 'REFUNDED']);
    expect(out.recoveredValue).toBe(250);
    expect(out.recovered).toBe(3); // attribution history is not reduced by the revenue rule
    expect(db.abandonedCartRecovery.aggregate).not.toHaveBeenCalled(); // no snapshot sum any more
  });

  it('detail: a later returned / refunded order shows 0 current revenue but keeps its attribution and the frozen value', async () => {
    for (const status of ['RETURNED', 'REFUNDED', 'CANCELLED', 'FAILED_DELIVERY']) {
      const db: any = { abandonedCartRecovery: { findUnique: jest.fn(async () => ({ id: 'r1', recoveredOrderId: 'o1', recoveredValue: '100.00', recoveredOrder: { id: 'o1', status, paymentStatus: 'PAID', total: '100.00' } })) } };
      const out: any = await new AbandonedCartService(db, { get: async () => SETTINGS } as any, {} as any).detail('r1');
      expect(out.recoveredValue).toBe(0);
      expect(out.recoveredValueAtAttribution).toBe('100.00');
      expect(out.recoveredOrderId).toBe('o1');
    }
    const ok: any = { abandonedCartRecovery: { findUnique: jest.fn(async () => ({ id: 'r1', recoveredOrderId: 'o1', recoveredValue: '100.00', recoveredOrder: { id: 'o1', status: 'PENDING', paymentStatus: 'UNPAID', total: '120.00' } })) } };
    const cod: any = await new AbandonedCartService(ok, { get: async () => SETTINGS } as any, {} as any).detail('r1');
    expect(cod.recoveredValue).toBe('120.00'); // COD UNPAID counts, and it is the CURRENT total, not the old snapshot
  });
});
