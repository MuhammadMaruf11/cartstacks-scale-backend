import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { OrdersBulkService } from './orders-bulk.service';

// In-memory doubles. `updateStatus` mimics OrdersService.updateStatus' contract
// for the cases that matter here (transition check + compare-and-swap + optional
// injected failures) — the REAL OrdersService is not loaded; this verifies the
// bulk layer's own behaviour (classification, per-order isolation, reporting).
type O = { id: string; orderNumber: string; status: string; customerName?: string; customerPhone?: string };

function build(orders: O[], opts: { perms?: string[]; failFor?: Record<string, Error> } = {}) {
  const db = orders.map((o) => ({ ...o }));
  const calls: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const audits: any[] = [];
  const FORWARD: Record<string, string> = { PENDING: 'CONFIRMED', CONFIRMED: 'PROCESSING', PROCESSING: 'READY_TO_SHIP', READY_TO_SHIP: 'SHIPPED' };

  const prisma: any = {
    order: {
      // the bulk layer must only ever SELECT id/orderNumber/status
      findMany: async ({ where, select }: any) => {
        if (select.customerName || select.customerPhone) throw new Error('PII selected');
        return db.filter((o) => where.id.in.includes(o.id)).map((o) => ({ id: o.id, orderNumber: o.orderNumber, status: o.status }));
      },
    },
  };
  const ordersSvc: any = {
    updateStatus: async (id: string, status: string, actor: string) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      calls.push(`${id}->${status}@${actor}`);
      await new Promise((r) => setImmediate(r));
      try {
        const injected = opts.failFor?.[id];
        if (injected) throw injected;
        const o = db.find((x) => x.id === id)!;
        if (o.status === status) return o;
        if (FORWARD[o.status] !== status) throw new BadRequestException(`Cannot move an order from ${o.status} to ${status}`);
        o.status = status;
        return o;
      } finally { inFlight--; }
    },
  };
  const permissions: any = { userHasPermission: async (_a: string, p: string) => (opts.perms ?? ['orders.bulk_update', 'orders.process', 'orders.ship']).includes(p) };
  const auditLog: any = { record: async (e: any) => { audits.push(e); } };
  return { service: new OrdersBulkService(prisma, ordersSvc, permissions, auditLog), db, calls, audits, maxInFlight: () => maxInFlight };
}

const O1: O = { id: 'o1', orderNumber: 'ORD-1', status: 'PENDING', customerName: 'Rahim', customerPhone: '017' };
const O2: O = { id: 'o2', orderNumber: 'ORD-2', status: 'PENDING', customerName: 'Karim', customerPhone: '018' };

describe('OrdersBulkService.advanceStatus', () => {
  it('refuses a bulk action without orders.bulk_update, even when the status permission is held, and changes nothing', async () => {
    const h = build([O1, O2], { perms: ['orders.process', 'orders.ship'] }); // status keys only
    await expect(h.service.advanceStatus({ ids: ['o1', 'o2'], status: 'CONFIRMED' } as any, 'staff1')).rejects.toThrow(/orders\.bulk_update/);
    expect(h.calls).toEqual([]);
    expect(h.db.map((o) => o.status)).toEqual(['PENDING', 'PENDING']);
    expect(h.audits).toEqual([]);
  });

  it('orders.bulk_update alone is not enough: the status permission is still required', async () => {
    const h = build([O1], { perms: ['orders.bulk_update'] });
    await expect(h.service.advanceStatus({ ids: ['o1'], status: 'CONFIRMED' } as any, 'u1')).rejects.toThrow(/orders\.process/);
    expect(h.calls).toEqual([]);
  });

  it('a dry run is also refused without orders.bulk_update (no preview leak)', async () => {
    const h = build([O1], { perms: ['orders.process'] });
    await expect(h.service.advanceStatus({ ids: ['o1'], status: 'CONFIRMED', dryRun: true } as any, 'u1')).rejects.toThrow(/orders\.bulk_update/);
  });

  it('advances eligible orders through the real single-order path, in sequence', async () => {
    const h = build([O1, O2]);
    const r = await h.service.advanceStatus({ ids: ['o1', 'o2'], status: 'CONFIRMED' } as any, 'admin1');
    expect(r.summary).toEqual({ updated: 2, unchanged: 0, skipped: 0, failed: 0 });
    expect(h.db.map((o) => o.status)).toEqual(['CONFIRMED', 'CONFIRMED']);
    expect(h.calls).toEqual(['o1->CONFIRMED@admin1', 'o2->CONFIRMED@admin1']);
    expect(h.maxInFlight()).toBe(1); // never concurrent: no multi-order lock pile-up
  });

  it('mixed batch: eligible / jump / terminal / unknown id are each reported, none silently dropped', async () => {
    const h = build([
      { id: 'a', orderNumber: 'A', status: 'PENDING' },
      { id: 'b', orderNumber: 'B', status: 'READY_TO_SHIP' }, // not allowed to move to CONFIRMED (PROCESSING -> CONFIRMED IS an allowed edge)
      { id: 'c', orderNumber: 'C', status: 'CANCELLED' },
      { id: 'd', orderNumber: 'D', status: 'CONFIRMED' },  // already at target
    ]);
    const r = await h.service.advanceStatus({ ids: ['a', 'b', 'c', 'd', 'ghost'], status: 'CONFIRMED' } as any, 'admin1');
    const by = Object.fromEntries(r.results.map((x) => [x.id, x]));
    expect(by.a.outcome).toBe('updated');
    expect(by.b.outcome).toBe('skipped');
    expect(by.c.outcome).toBe('skipped');
    expect(by.d.outcome).toBe('unchanged');
    expect(by.ghost.outcome).toBe('failed');
    expect(r.results.length).toBe(5);
    expect(h.calls).toEqual(['a->CONFIRMED@admin1']); // only the eligible one touched the service
    expect(h.db.find((o) => o.id === 'b')!.status).toBe('READY_TO_SHIP');
    expect(h.db.find((o) => o.id === 'c')!.status).toBe('CANCELLED');
  });

  it('duplicate ids are processed once and reported', async () => {
    const h = build([O1]);
    const r = await h.service.advanceStatus({ ids: ['o1', 'o1', ' o1 '], status: 'CONFIRMED' } as any, 'admin1');
    expect(h.calls.length).toBe(1);
    expect(r.duplicatesIgnored).toBe(2);
    expect(r.processed).toBe(1);
  });

  it('a repeated / double-submitted request is harmless: already-advanced orders are "unchanged"', async () => {
    const h = build([O1, O2]);
    await h.service.advanceStatus({ ids: ['o1', 'o2'], status: 'CONFIRMED' } as any, 'admin1');
    const again = await h.service.advanceStatus({ ids: ['o1', 'o2'], status: 'CONFIRMED' } as any, 'admin1');
    expect(again.summary).toEqual({ updated: 0, unchanged: 2, skipped: 0, failed: 0 });
    expect(h.calls.length).toBe(2); // second request made NO further service calls
  });

  it('a concurrent change on one order fails only that order; the rest still succeed', async () => {
    const h = build([O1, O2], { failFor: { o1: new ConflictException('Order ORD-1 was already updated by another request — please refresh and try again.') } });
    const r = await h.service.advanceStatus({ ids: ['o1', 'o2'], status: 'CONFIRMED' } as any, 'admin1');
    expect(r.results.find((x) => x.id === 'o1')!.outcome).toBe('failed');
    expect(r.results.find((x) => x.id === 'o1')!.reason).toMatch(/already updated by another request/);
    expect(r.results.find((x) => x.id === 'o2')!.outcome).toBe('updated');
    expect(h.db.find((o) => o.id === 'o2')!.status).toBe('CONFIRMED');
  });

  it('state that changed between read and write (service rejects the transition) is reported as skipped', async () => {
    const h = build([O1], { failFor: { o1: new BadRequestException('Cannot move an order from CANCELLED to CONFIRMED') } });
    const r = await h.service.advanceStatus({ ids: ['o1'], status: 'CONFIRMED' } as any, 'admin1');
    expect(r.results[0].outcome).toBe('skipped');
  });

  it('unexpected errors are reported generically — no internals leak', async () => {
    const h = build([O1], { failFor: { o1: new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2') } });
    const r = await h.service.advanceStatus({ ids: ['o1'], status: 'CONFIRMED' } as any, 'admin1');
    expect(r.results[0].outcome).toBe('failed');
    expect(JSON.stringify(r)).not.toContain('hunter2');
    expect(JSON.stringify(r)).not.toContain('10.0.0.5');
  });

  it('authorization: lacking the target-status permission is a 403 and nothing is read or changed', async () => {
    const h = build([O1], { perms: ['orders.bulk_update', 'orders.process'] }); // no orders.ship
    let err: any;
    try { await h.service.advanceStatus({ ids: ['o1'], status: 'SHIPPED' } as any, 'admin1'); } catch (e) { err = e; }
    expect(err instanceof ForbiddenException).toBe(true);
    expect(h.calls.length).toBe(0);
    expect(h.audits.length).toBe(0);
  });

  it('dry run reports what would happen and changes nothing (no service call, no audit)', async () => {
    const h = build([O1, { id: 'x', orderNumber: 'X', status: 'SHIPPED' }]);
    const r = await h.service.advanceStatus({ ids: ['o1', 'x'], status: 'CONFIRMED', dryRun: true } as any, 'admin1');
    expect(r.dryRun).toBe(true);
    expect(r.results.find((x) => x.id === 'o1')!.outcome).toBe('updated');
    expect(r.results.find((x) => x.id === 'x')!.outcome).toBe('skipped');
    expect(h.calls.length).toBe(0);
    expect(h.db[0].status).toBe('PENDING');
    expect(h.audits.length).toBe(0);
  });

  // 11EG widened the bulk targets to every status the single order offers EXCEPT PENDING; stock/permission safety now lives in the per-order
  // OrdersService.updateStatus call, and a finished order is never reopened in bulk. Both halves are asserted here.
  it('PENDING is refused as a bulk target, and finished orders are never reopened in bulk (nothing reaches the order service)', async () => {
    const all = ['orders.bulk_update', 'orders.process', 'orders.cancel', 'orders.deliver', 'orders.refund', 'orders.return'];
    const p = build([{ id: 'p', orderNumber: 'P', status: 'PROCESSING' }], { perms: all });
    const rp = await p.service.advanceStatus({ ids: ['p'], status: 'PENDING' } as any, 'admin1').catch((e: any) => ({ results: [{ outcome: 'skipped', thrown: String(e?.message) }] }));
    expect(rp.results[0].outcome).toBe('skipped');
    expect(p.calls.length).toBe(0);
    for (const from of ['COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY']) {
      for (const status of ['PROCESSING', 'CANCELLED', 'COMPLETED', 'REFUNDED', 'RETURNED', 'FAILED_DELIVERY'].filter((x) => x !== from)) {
        const h = build([{ id: 'f', orderNumber: 'F', status: from }], { perms: all });
        const r = await h.service.advanceStatus({ ids: ['f'], status } as any, 'admin1');
        expect(r.results[0].outcome).toBe('skipped');
        expect(h.calls.length).toBe(0);
      }
    }
  });

  it('responses never contain customer name/phone (and the bulk read never selects them)', async () => {
    const h = build([O1, O2]);
    const r = await h.service.advanceStatus({ ids: ['o1', 'o2'], status: 'CONFIRMED' } as any, 'admin1');
    const text = JSON.stringify(r);
    for (const pii of ['Rahim', 'Karim', '017', '018', 'customerName', 'customerPhone']) expect(text).not.toContain(pii);
  });

  it('writes ONE audit summary with the actor, target, counts and problem ids (no PII)', async () => {
    const h = build([O1, { id: 'b', orderNumber: 'B', status: 'CANCELLED' }]);
    await h.service.advanceStatus({ ids: ['o1', 'b'], status: 'CONFIRMED' } as any, 'admin9');
    expect(h.audits.length).toBe(1);
    expect(h.audits[0].actorId).toBe('admin9');
    expect(h.audits[0].action).toBe('orders.bulk_status');
    expect(h.audits[0].after.summary).toEqual({ updated: 1, unchanged: 0, skipped: 1, failed: 0 });
    expect(h.audits[0].after.problems[0].id).toBe('b');
  });

  it('an audit-log failure does not turn a completed change into an error', async () => {
    const h = build([O1]);
    (h.service as any).auditLog = { record: async () => { throw new Error('db down'); } };
    const r = await h.service.advanceStatus({ ids: ['o1'], status: 'CONFIRMED' } as any, 'admin1');
    expect(r.summary.updated).toBe(1);
  });
});
