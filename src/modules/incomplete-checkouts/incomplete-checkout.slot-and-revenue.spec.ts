/* eslint-disable @typescript-eslint/no-explicit-any */
import { ConflictException } from '@nestjs/common';
import { IncompleteCheckoutService } from './incomplete-checkout.service';
import { DEFAULT_SETTINGS } from './incomplete-checkout.settings';
import { pickCompletingOrder } from './incomplete-checkout.policy';
import { slotTable, p2002 } from '../../common/utils/recovery-slot.testkit';

// In-memory stand-in (see recovery-slot.testkit.ts). It proves the code's compare-and-swap / 409 handling and the
// storefront / revenue / scrub rules; it is NOT PostgreSQL, so the real partial unique index still needs a DB check.
const SETTINGS: any = { ...DEFAULT_SETTINGS, enabled: true };
const H = 3_600_000;
const row = (id: string, status: string, over: any = {}) => ({ id, checkoutId: 'c1', sequence: Number(id.slice(1)), status, outcomeUnknown: false, ...over });

function build(rows: any[], enabled = true) {
  const parent: any = { status: 'ACTIVE', emailsSent: 0, lastActivityAt: new Date(Date.now() - 48 * H), customerId: null, contactEmail: 'g@example.com' };
  const emails = slotTable(rows, 'checkoutId', 'checkout', { c1: parent });
  const db: any = {
    incompleteCheckoutEmail: { ...emails, updateMany: jest.fn(emails.updateMany), createMany: jest.fn(emails.createMany) },
    incompleteCheckout: {
      findUnique: jest.fn(async () => ({ id: 'c1', ...parent, emails: parent.emails })),
      updateMany: jest.fn(async () => ({ count: 1 })),
      findMany: jest.fn(async () => [{ id: 'c1', emailsSent: 0, lastActivityAt: parent.lastActivityAt, lastEmailAt: null, redeemedAt: null, emails: parent.emails }]),
    },
    $executeRaw: jest.fn(async () => 0),
    $transaction: jest.fn(async (fn: any) => fn(db)),
  };
  const settings: any = { get: jest.fn(async () => ({ ...SETTINGS, enabled })) };
  const audit: any = { record: jest.fn(async () => undefined) };
  const svc = new IncompleteCheckoutService(db, settings, audit, {} as any);
  return { svc, db, parent, emails };
}

describe('10B one safe e-mail slot per checkout', () => {
  it('retry: a sibling that became FAILED+UNKNOWN after the (stale) pre-read still blocks the retry', async () => {
    const rows = [row('e1', 'FAILED'), row('e2', 'SENDING')];
    const { svc, db } = build(rows);
    const real = db.incompleteCheckoutEmail.findUnique;
    db.incompleteCheckoutEmail.findUnique = jest.fn(async (a: any) => ({ ...(await real(a)), checkout: { status: 'ACTIVE', emails: [] } }));
    rows[1].status = 'FAILED';
    rows[1].outcomeUnknown = true;
    await expect(svc.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(rows[0].status).toBe('FAILED');
  });
  it('retry: a unique violation from the UPDATE is a 409, never a 500', async () => {
    const rows = [row('e1', 'FAILED')];
    const { svc, db } = build(rows);
    db.incompleteCheckoutEmail.updateMany = jest.fn(async () => { throw p2002(); });
    await expect(svc.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
  });
  it('retry vs a manual send that lands between pre-read and UPDATE: exactly one blocking row', async () => {
    const rows = [row('e1', 'FAILED')];
    const { svc, db, emails } = build(rows);
    const real = db.incompleteCheckoutEmail.findUnique;
    db.incompleteCheckoutEmail.findUnique = jest.fn(async (a: any) => {
      const r = await real(a);
      await emails.createMany({ data: [{ checkoutId: 'c1', sequence: 2, trigger: 'manual', status: 'PENDING' }], skipDuplicates: true });
      return { ...r, checkout: { status: 'ACTIVE', emails: [] } };
    });
    await expect(svc.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(rows.filter((r) => ['PENDING', 'SENDING'].includes(r.status))).toHaveLength(1);
    expect(rows.find((r) => r.id === 'e1')!.status).toBe('FAILED');
  });
  it('retry vs the scheduler: the scheduler slot wins and the retry is refused', async () => {
    const rows = [row('e1', 'FAILED')];
    const { svc, db, parent } = build(rows);
    const real = db.incompleteCheckoutEmail.findUnique;
    db.incompleteCheckoutEmail.findUnique = jest.fn(async (a: any) => {
      const r = await real(a);
      // the scheduler read the attempt BEFORE e1 failed, so it plans seq 2 ... but it stops on any FAILED sibling; model the
      // case where its snapshot had no emails at all and it inserted a fresh row
      await db.incompleteCheckoutEmail.createMany({ data: [{ checkoutId: 'c1', sequence: 2, trigger: 'auto', status: 'PENDING' }], skipDuplicates: true });
      return { ...r, checkout: { status: 'ACTIVE', emails: [] } };
    });
    await expect(svc.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(parent.emails.filter((r: any) => ['PENDING', 'SENDING'].includes(r.status))).toHaveLength(1);
  });
  it('UNKNOWN outcome blocks the scheduler, a manual send and a retry of another failed e-mail', async () => {
    const rows = [row('e1', 'FAILED', { outcomeUnknown: true }), row('e2', 'FAILED')];
    const { svc, db, parent } = build(rows);
    db.incompleteCheckout.findMany = jest.fn(async () => [{ id: 'c1', emailsSent: 0, lastActivityAt: parent.lastActivityAt, lastEmailAt: null, redeemedAt: null, emails: parent.emails }]);
    expect(await svc.scheduleDue(db, SETTINGS, new Date())).toBe(0);
    expect(db.incompleteCheckoutEmail.createMany).not.toHaveBeenCalled();
    await expect(svc.queueManualSend('c1', 'a')).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.retryEmail('e2', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(parent.emails.map((r: any) => r.status)).toEqual(['FAILED', 'FAILED']);
  });
  it('concurrent manual sends create exactly one slot', async () => {
    const rows: any[] = [];
    const { svc, db } = build(rows);
    db.incompleteCheckout.findUnique = jest.fn(async () => ({ id: 'c1', status: 'ACTIVE', emailsSent: 0, lastActivityAt: new Date(Date.now() - 48 * H), customerId: null, contactEmail: 'g@example.com', emails: [] }));
    const res = await Promise.allSettled([svc.queueManualSend('c1', 'a'), svc.queueManualSend('c1', 'b')]);
    expect(rows.filter((r) => r.status === 'PENDING')).toHaveLength(1);
    expect(res.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(((res.find((r) => r.status === 'rejected') as any).reason)).toBeInstanceOf(ConflictException);
  });
});

describe('10B completion is separate from revenue', () => {
  const ord = (o: any = {}) => ({ id: 'o1', idempotencyKey: null, customerId: null, customerEmail: 'g@example.com', customerPhone: null, createdAt: new Date(), total: 100, status: 'PENDING', paymentStatus: 'UNPAID', storefront: true, productIds: ['p1'], ...o });
  const attempt = { id: 'c1', redeemedAt: null, recoveredFromId: null };

  it('a storefront order completes the attempt and is linked with its value', async () => {
    const { svc, db } = build([]);
    expect(await svc.markCompleted(db, attempt, ord(), new Date())).toBe(true);
    expect(db.incompleteCheckout.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'COMPLETED', orderId: 'o1', completedValue: 100 });
  });
  it('an admin-created / imported / third-party order CLOSES the attempt (no more reminders) but is neither linked nor credited', async () => {
    const { svc, db } = build([row('e1', 'PENDING')]);
    expect(await svc.markCompleted(db, attempt, ord({ storefront: false }), new Date())).toBe(true);
    const data = db.incompleteCheckout.updateMany.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: 'CLOSED', closedReason: 'order_placed' });
    expect(data.orderId).toBeUndefined();
    expect(data.completedValue).toBeUndefined();
    expect(db.incompleteCheckoutEmail.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'CANCELLED', lastError: 'already_completed' } }));
  });
  it('a later-CANCELLED storefront order still completes the attempt (no abandoned e-mail follows)', () => {
    const id: any = { attemptKey: 'KEY-0123456789abcdef', customerId: null, emails: [], phones: [], snapshotProductIds: ['p1'] };
    const picked = pickCompletingOrder(id, [ord({ status: 'CANCELLED', idempotencyKey: 'KEY-0123456789abcdef' }) as any]);
    expect(picked?.id).toBe('o1');
  });
  it('the same order can not complete (and be counted for) two attempts: the second is closed without a value', async () => {
    const { svc, db } = build([]);
    let calls = 0;
    db.incompleteCheckout.updateMany = jest.fn(async () => { if (calls++ === 0) throw p2002(); return { count: 1 }; });
    expect(await svc.markCompleted(db, attempt, ord(), new Date())).toBe(true);
    expect(db.incompleteCheckout.updateMany.mock.calls[1][0].data).toMatchObject({ completedValue: null, recoveredAt: null, closedReason: 'order_placed' });
  });
});

describe('10B data minimisation does not depend on the feature flag', () => {
  it('maintain() with sending DISABLED still scrubs finished guest contacts, and does nothing else', async () => {
    const { svc, db } = build([], false);
    db.$executeRaw = jest.fn(async () => 7);
    const out: any = await svc.maintain(db, new Date());
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ enabled: false, scrubbed: 7, scheduled: 0, completed: 0 });
    expect(db.incompleteCheckoutEmail.createMany).not.toHaveBeenCalled();
  });
  it('scrub is bounded, only touches NON-ACTIVE attempts older than the retention, and only the contact columns', async () => {
    const { svc, db } = build([]);
    db.$executeRaw = jest.fn(async () => 3);
    expect(await svc.scrubFinishedContacts(db, new Date())).toBe(3);
    const q: any = db.$executeRaw.mock.calls[0][0];
    const sql = (q.sql ?? q.strings.join('?')) as string;
    expect(sql).toMatch(/"status" <> 'ACTIVE'/);
    expect(sql).toMatch(/LIMIT/);
    expect(sql).toMatch(/SET "contactEmail" = NULL, "contactPhone" = NULL/);
    expect(sql).not.toMatch(/DELETE/i);
  });
});
