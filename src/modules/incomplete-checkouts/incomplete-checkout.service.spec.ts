/* eslint-disable @typescript-eslint/no-explicit-any */
import { ConflictException, GoneException, NotFoundException } from '@nestjs/common';
import { matches, applyData } from '../abandoned-carts/abandoned-cart.testkit';
import { generateRecoveryToken, hashRecoveryToken } from '../abandoned-carts/abandoned-cart.token';
import { IncompleteCheckoutService } from './incomplete-checkout.service';
import { DEFAULT_SETTINGS } from './incomplete-checkout.settings';

// In-memory stand-in for the Prisma calls the service makes. It enforces the SAME unique constraints the migration creates
// (attemptKey, orderId, (checkoutId,sequence), (checkoutId,eventKey) and one ACTIVE attempt per owner) so the service's
// supersede / compare-and-swap / P2002 handling is exercised. It is NOT Prisma and has no transaction rollback: it proves
// the code's logic, not PostgreSQL's behaviour.
const SETTINGS = { ...DEFAULT_SETTINGS, enabled: true };
const H = 3_600_000;
const KEY = 'KEY-0123456789abcdef';
const KEY2 = 'KEY-ffffffffffffffff';
const p2002 = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
const items = [{ productId: 'p1', productVariationId: 'v1', quantity: 2 }];
const snap = [{ productId: 'p1', productVariationId: 'v1', quantity: 2, name: 'Bike' }];

function build(o: { checkouts?: any[]; emails?: any[]; orders?: any[]; enabled?: boolean; lines?: any[] } = {}) {
  const ck: any[] = o.checkouts ?? [];
  const em: any[] = o.emails ?? [];
  const ev: any[] = [];
  const orders: any[] = o.orders ?? [];
  const link = () => {
    for (const c of ck) c.emails = em.filter((e) => e.checkoutId === c.id);
    for (const e of em) e.checkout = ck.find((c) => c.id === e.checkoutId);
  };
  link();
  let seq = 0;
  const liveDup = (r: any) => ck.some((x) => x.id !== r.id && x.status === 'ACTIVE' && r.status === 'ACTIVE' && ((r.customerId && x.customerId === r.customerId) || (!r.customerId && r.contactEmail && !x.customerId && x.contactEmail === r.contactEmail)));
  const checkouts: any = {
    findUnique: async ({ where }: any) => ck.find((r) => matches(r, where)) ?? null,
    findMany: async ({ where }: any = {}) => ck.filter((r) => matches(r, where)),
    updateMany: async ({ where, data }: any) => {
      let n = 0;
      for (const r of ck) {
        if (!matches(r, where)) continue;
        if (data.orderId && ck.some((x) => x.id !== r.id && x.orderId === data.orderId)) throw p2002();
        applyData(r, data);
        n++;
      }
      return { count: n };
    },
    create: async ({ data }: any) => {
      const row = { id: `c${++seq}`, status: 'ACTIVE', emailsSent: 0, redeemedAt: null, orderId: null, ...data };
      if (ck.some((x) => x.attemptKey === row.attemptKey)) throw p2002();
      if (liveDup(row)) throw p2002();
      ck.push(row);
      link();
      return row;
    },
  };
  const emails: any = {
    findUnique: async ({ where }: any) => em.find((r) => matches(r, where)) ?? null,
    findFirst: async ({ where }: any) => em.filter((r) => matches(r, where))[0] ?? null,
    updateMany: async ({ where, data }: any) => { let n = 0; for (const r of em) if (matches(r, where)) { applyData(r, data); n++; } return { count: n }; },
    createMany: async ({ data }: any) => {
      let n = 0;
      for (const d of data) {
        if (em.some((x) => x.checkoutId === d.checkoutId && x.sequence === d.sequence)) continue;
        // partial unique index incomplete_checkout_emails_one_blocking_per_checkout (migration 20270103010000): ON CONFLICT DO NOTHING
        if (['PENDING', 'SENDING'].includes(d.status) && em.some((x) => x.checkoutId === d.checkoutId && (x.status === 'PENDING' || x.status === 'SENDING' || (x.status === 'FAILED' && x.outcomeUnknown === true)))) continue;
        em.push({ id: `e${em.length + 1}`, outcomeUnknown: false, redeemedAt: null, ...d });
        n++;
      }
      link();
      return { count: n };
    },
  };
  const events: any = {
    createMany: async ({ data }: any) => { for (const d of data) if (!ev.some((x) => x.checkoutId === d.checkoutId && x.eventKey === d.eventKey)) ev.push(d); return { count: data.length }; },
  };
  const prisma: any = {
    incompleteCheckout: checkouts, incompleteCheckoutEmail: emails, incompleteCheckoutEvent: events,
    order: { findUnique: async ({ where }: any) => orders.find((r) => matches(r, where)) ?? null },
    $queryRaw: jest.fn(async () => []),
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
  };
  const settings: any = { get: jest.fn(async () => ({ ...SETTINGS, enabled: o.enabled ?? true })) };
  const audit: any = { record: jest.fn(async () => undefined) };
  const quote = jest.fn(async () => ({ total: 123 }));
  const svc = new IncompleteCheckoutService(prisma, settings, audit, { quote } as any);
  jest.spyOn(svc, 'resolveLines').mockImplementation(async () => ({ lines: (o.lines ?? snap) as any, value: 20 }));
  return { svc, ck, em, ev, prisma, audit, quote, orders, link };
}

const dto = (o: any = {}) => ({ attemptKey: KEY, stage: 'CONTACT', items, contactEmail: 'guest@example.com', ...o }) as any;
const customer = { id: 'u1', role: 'CUSTOMER' };

describe('tracking: a checkout is stored only once it meaningfully started, with minimal data', () => {
  it('stores nothing while the feature is off, for a bad key, an unusable cart, or a guest with no e-mail', async () => {
    expect(await build({ enabled: false }).svc.track(dto())).toEqual({ tracked: false, reason: 'disabled' });
    expect(await build().svc.track(dto({ attemptKey: 'short' }))).toEqual({ tracked: false, reason: 'invalid_key' });
    expect(await build().svc.track(dto({ contactEmail: undefined }))).toEqual({ tracked: false, reason: 'no_contact' });
    expect(await build().svc.track(dto({ contactEmail: 'not-an-email', contactPhone: '01712345678' }))).toEqual({ tracked: false, reason: 'no_contact' }); // a phone alone is never stored
    const b = build({ lines: [] });
    expect(await b.svc.track(dto())).toEqual({ tracked: false, reason: 'no_valid_items' });
    expect(b.ck).toHaveLength(0);
  });
  it('a GUEST is stored with the e-mail they typed (normalised) and their phone only alongside it; no prices come from the client', async () => {
    const b = build();
    expect(await b.svc.track(dto({ contactEmail: ' Guest@Example.COM ', contactPhone: '01712345678', cartValue: 1 }))).toEqual({ tracked: true });
    expect(b.ck).toHaveLength(1);
    expect(b.ck[0]).toMatchObject({ attemptKey: KEY, customerId: null, contactEmail: 'guest@example.com', contactPhone: '8801712345678', status: 'ACTIVE', stage: 'CONTACT', cartValue: 20 });
    expect(JSON.stringify(b.ck[0])).not.toMatch(/card|cvv|password|otp/i);
    expect(b.ev.map((e) => e.eventKey)).toEqual(['started', 'stage:CONTACT']);
  });
  it('a signed-in CUSTOMER is identified by the verified JWT and the body contact is ignored; a non-customer role is treated as a guest', async () => {
    const b = build();
    await b.svc.track(dto({ contactEmail: 'someone-else@example.com' }), customer);
    expect(b.ck[0]).toMatchObject({ customerId: 'u1', contactEmail: null, contactPhone: null });
    const c = build();
    expect(await c.svc.track(dto({ contactEmail: undefined }), { id: 'a1', role: 'ADMIN' })).toEqual({ tracked: false, reason: 'no_contact' });
  });
  it('DUPLICATE PREVENTION: tracking the same key again refreshes ONE attempt; the stage only moves forward', async () => {
    const b = build();
    await b.svc.track(dto({ stage: 'PAYMENT' }));
    await b.svc.track(dto({ stage: 'CONTACT' }));
    await b.svc.track(dto({ stage: 'PAYMENT' }));
    expect(b.ck).toHaveLength(1);
    expect(b.ck[0].stage).toBe('PAYMENT');
    expect(b.ev.filter((e) => e.eventKey === 'started')).toHaveLength(1);
    expect(b.ev.map((e) => e.eventKey)).toEqual(expect.arrayContaining(['stage:CONTACT', 'stage:SHIPPING', 'stage:PAYMENT']));
  });
  it('a NEW key for the same customer supersedes the old live attempt and continues it (one live attempt per owner, e-mails already sent still count)', async () => {
    const b = build();
    await b.svc.track(dto(), customer);
    b.ck[0].emailsSent = 1;
    b.ck[0].lastEmailAt = new Date(Date.now() - 30 * 60_000);
    b.ck[0].lastActivityAt = new Date(Date.now() - 10 * 60_000); // still within the inactivity window
    await b.svc.track(dto({ attemptKey: KEY2 }), customer);
    expect(b.ck.filter((c) => c.status === 'ACTIVE')).toHaveLength(1);
    expect(b.ck[0]).toMatchObject({ status: 'CLOSED', closedReason: 'superseded' });
    expect(b.ck[1]).toMatchObject({ attemptKey: KEY2, status: 'ACTIVE', emailsSent: 1 });
    expect(b.ck[1].startedAt.getTime()).toBe(b.ck[0].startedAt.getTime());
  });
  it('a cart restart after a long pause is a FRESH attempt (old counters are not carried over)', async () => {
    const b = build();
    await b.svc.track(dto(), customer);
    b.ck[0].emailsSent = 2;
    b.ck[0].lastActivityAt = new Date(Date.now() - 5 * H);
    await b.svc.track(dto({ attemptKey: KEY2 }), customer);
    expect(b.ck[1].emailsSent).toBe(0);
  });
  it('a key that already has an order closes the attempt and stores nothing new', async () => {
    const order = { id: 'o1', idempotencyKey: KEY, createdAt: new Date(), total: 55, status: 'PENDING', items: [{ productId: 'p1' }] };
    const b = build({ orders: [order], checkouts: [{ id: 'c9', attemptKey: KEY, status: 'ACTIVE', customerId: null, contactEmail: 'guest@example.com', startedAt: new Date(Date.now() - H), itemsSnapshot: snap, emails: [] }] });
    // completeByKey reads the order with the key; the fake order table answers findUnique by idempotencyKey
    expect(await b.svc.track(dto())).toEqual({ tracked: false, reason: 'completed' });
    expect(b.ck[0]).toMatchObject({ status: 'COMPLETED', orderId: 'o1', completedValue: 55 });
  });
  it('NEVER revives a finished attempt, and another owner\'s attempt answers exactly like a closed one', async () => {
    for (const status of ['COMPLETED', 'EXPIRED', 'CLOSED', 'DISABLED']) {
      const b = build({ checkouts: [{ id: 'c1', attemptKey: KEY, status, customerId: null, contactEmail: 'guest@example.com', stage: 'CONTACT', itemsSnapshot: snap, emails: [] }] });
      expect(await b.svc.track(dto())).toEqual({ tracked: false, reason: 'closed' });
      expect(b.ck[0].status).toBe(status);
    }
    const mine = build({ checkouts: [{ id: 'c1', attemptKey: KEY, status: 'ACTIVE', customerId: 'u1', stage: 'CONTACT', itemsSnapshot: snap, emails: [] }] });
    expect(await mine.svc.track(dto(), { id: 'u2', role: 'CUSTOMER' })).toEqual({ tracked: false, reason: 'closed' });
    expect(await mine.svc.track(dto())).toEqual({ tracked: false, reason: 'closed' }); // a guest with the same key
  });
  it('renewed activity re-plans the next e-mail, but never after a failed / unknown delivery or a redeemed link', async () => {
    const base = { id: 'c1', attemptKey: KEY, status: 'ACTIVE', customerId: null, contactEmail: 'guest@example.com', stage: 'CONTACT', itemsSnapshot: snap, emailsSent: 0, lastEmailAt: null, redeemedAt: null, nextEmailAt: null };
    const a = build({ checkouts: [{ ...base }] });
    await a.svc.track(dto());
    expect(a.ck[0].nextEmailAt).toBeInstanceOf(Date);
    const failed = build({ checkouts: [{ ...base }], emails: [{ id: 'e1', checkoutId: 'c1', sequence: 1, status: 'FAILED', outcomeUnknown: true }] });
    await failed.svc.track(dto());
    expect(failed.ck[0].nextEmailAt).toBeNull();
    const redeemed = build({ checkouts: [{ ...base, redeemedAt: new Date() }] });
    await redeemed.svc.track(dto());
    expect(redeemed.ck[0].nextEmailAt).toBeNull();
  });
});

describe('completion', () => {
  const order = { id: 'o1', idempotencyKey: KEY, customerId: null, customerEmail: null, customerPhone: null, createdAt: new Date(), total: 99, status: 'PENDING', productIds: ['p1'] };
  const row = () => ({ id: 'c1', attemptKey: KEY, status: 'ACTIVE', redeemedAt: null, recoveredFromId: null, orderId: null, emails: [] });

  it('is IDEMPOTENT: closing twice (or from two instances) changes nothing the second time, and cancels queued e-mails', async () => {
    const b = build({ checkouts: [row()], emails: [{ id: 'e1', checkoutId: 'c1', sequence: 1, status: 'PENDING' }] });
    const [x, y] = await Promise.all([b.svc.markCompleted(b.prisma, b.ck[0], order, new Date()), b.svc.markCompleted(b.prisma, b.ck[0], order, new Date())]);
    expect([x, y].filter(Boolean)).toHaveLength(1);
    expect(b.ck[0]).toMatchObject({ status: 'COMPLETED', orderId: 'o1', completedValue: 99, nextEmailAt: null });
    expect(b.em[0]).toMatchObject({ status: 'CANCELLED', lastError: 'already_completed' });
    expect(b.ev.filter((e) => e.eventKey === 'order_completed')).toHaveLength(1);
  });
  it('is PERMANENT: a completed attempt is never closed again nor reopened, whatever happens next', async () => {
    const b = build({ checkouts: [{ ...row(), status: 'COMPLETED' }] });
    expect(await b.svc.markCompleted(b.prisma, b.ck[0], order, new Date())).toBe(false);
    expect(b.ck[0].status).toBe('COMPLETED');
  });
  it('an order that already completed another attempt (UNIQUE orderId) closes this one WITHOUT counting it twice', async () => {
    const b = build({ checkouts: [{ ...row(), id: 'c0', status: 'COMPLETED', orderId: 'o1' }, { ...row(), id: 'c1' }] });
    expect(await b.svc.markCompleted(b.prisma, b.ck[1], order, new Date())).toBe(true);
    expect(b.ck[1]).toMatchObject({ status: 'COMPLETED', closedReason: 'order_placed', completedValue: null, recoveredAt: null });
    expect(b.ck[1].orderId).toBeNull();
  });
  it('an order placed after the recovery link was redeemed counts as RECOVERED; an ordinary completion does not', async () => {
    const redeemedAt = new Date(Date.now() - 10 * 60_000);
    const rec = build({ checkouts: [{ ...row(), redeemedAt }] });
    await rec.svc.markCompleted(rec.prisma, rec.ck[0], order, new Date());
    expect(rec.ck[0].recoveredAt).toEqual(order.createdAt);
    expect(rec.ev.map((e) => e.eventKey)).toEqual(expect.arrayContaining(['order_completed', 'recovered']));
    const plain = build({ checkouts: [row()] });
    await plain.svc.markCompleted(plain.prisma, plain.ck[0], order, new Date());
    expect(plain.ck[0].recoveredAt).toBeUndefined();
  });
});

describe('recovery link: ownership, expiry, single use, revalidation', () => {
  const T = generateRecoveryToken();
  const mk = (over: any = {}, emailOver: any = {}) => build({
    checkouts: [{ id: 'c1', attemptKey: KEY, status: 'ACTIVE', customerId: null, contactEmail: 'guest@example.com', itemsSnapshot: snap, deliveryZoneId: 'z1', couponCode: null, openedAt: null, redeemedAt: null, ...over }],
    emails: [{ id: 'e1', checkoutId: 'c1', sequence: 1, status: 'SENT', tokenHash: hashRecoveryToken(T), tokenExpiresAt: new Date(Date.now() + 2 * 24 * H), redeemedAt: null, openedAt: null, ...emailOver }],
  });
  const stub = (svc: any, lines?: any[]) => jest.spyOn(svc, 'revalidate').mockResolvedValue(lines ?? [{ productId: 'p1', productVariationId: 'v1', name: 'Bike', available: true, quantity: 2, unitPrice: 10 }]);

  it('peek answers identically for an unknown and a malformed token, and records only the first open', async () => {
    const b = mk();
    expect(await b.svc.peek('nope')).toEqual({ valid: false, reason: 'invalid' });
    expect(await b.svc.peek(generateRecoveryToken())).toEqual({ valid: false, reason: 'invalid' });
    expect(await b.svc.peek(T)).toEqual({ valid: true, requiresSignIn: false });
    await b.svc.peek(T);
    expect(b.ev.filter((e) => e.eventKey === 'link_opened')).toHaveLength(1);
  });
  it('a valid guest link restores the lines and re-quotes server-side (delivery, discount) with the same pipeline as orders', async () => {
    const b = mk({ couponCode: 'SAVE10' });
    stub(b.svc);
    const r: any = await b.svc.redeem(T);
    expect(r.items[0]).toMatchObject({ available: true, unitPrice: 10 });
    expect(r.quote).toEqual({ total: 123 });
    expect(r.coupon).toEqual({ code: 'SAVE10', applied: true });
    expect(b.quote).toHaveBeenCalledWith({ items: [{ productId: 'p1', productVariationId: 'v1', quantity: 2 }], deliveryZoneId: 'z1', couponCode: 'SAVE10' });
    expect(b.ck[0].redeemedAt).toBeInstanceOf(Date);
    expect(b.ck[0].nextEmailAt).toBeNull();
  });
  it('a coupon that no longer applies is dropped and reported, never silently kept', async () => {
    const b = mk({ couponCode: 'OLD' });
    stub(b.svc);
    b.quote.mockImplementationOnce(async () => { throw new Error('coupon expired'); });
    const r: any = await b.svc.redeem(T);
    expect(r.coupon).toEqual({ code: 'OLD', applied: false, reason: 'no_longer_valid' });
    expect(r.quote).toEqual({ total: 123 });
  });
  it('without a delivery area there is no quote (checkout prices it when the customer picks the area)', async () => {
    const b = mk({ deliveryZoneId: null });
    stub(b.svc);
    expect((await b.svc.redeem(T) as any).quote).toBeNull();
  });
  it('OWNERSHIP: a signed-in customer\'s link works only for that customer; everyone else gets the same 404 as an unknown link', async () => {
    const b = mk({ customerId: 'u1', contactEmail: null });
    stub(b.svc);
    await expect(b.svc.redeem(T)).rejects.toBeInstanceOf(NotFoundException); // guest
    await expect(b.svc.redeem(T, { id: 'u2', role: 'CUSTOMER' })).rejects.toBeInstanceOf(NotFoundException); // another customer
    await expect(b.svc.redeem(T, { id: 'u1', role: 'ADMIN' })).rejects.toBeInstanceOf(NotFoundException); // not a customer session
    await expect(b.svc.redeem('garbage')).rejects.toBeInstanceOf(NotFoundException);
    expect(b.em[0].redeemedAt).toBeNull(); // nothing was spent by the refused attempts
    expect(await b.svc.peek(T)).toEqual({ valid: true, requiresSignIn: true });
    await expect(b.svc.redeem(T, customer)).resolves.toMatchObject({ retried: false });
  });
  it('the response of a guest link carries product lines only (no e-mail, phone, address or attempt id)', async () => {
    const b = mk();
    stub(b.svc);
    const s = JSON.stringify(await b.svc.redeem(T));
    expect(s).not.toMatch(/guest@example|KEY-0123|contactEmail|customerId/);
  });
  it('EXPIRED, CANCELLED/never-sent and no-longer-ACTIVE links are refused with a clear error', async () => {
    const exp = mk({}, { tokenExpiresAt: new Date(Date.now() - 1000) });
    stub(exp.svc);
    await expect(exp.svc.redeem(T)).rejects.toThrow(/expired/);
    expect(await exp.svc.peek(T)).toEqual({ valid: false, reason: 'expired' });
    const pending = mk({}, { status: 'PENDING' });
    stub(pending.svc);
    await expect(pending.svc.redeem(T)).rejects.toBeInstanceOf(NotFoundException);
    for (const status of ['COMPLETED', 'DISABLED', 'EXPIRED', 'CLOSED']) {
      const b = mk({ status });
      stub(b.svc);
      await expect(b.svc.redeem(T)).rejects.toBeInstanceOf(GoneException);
      expect((await b.svc.peek(T)).valid).toBe(false);
      expect(b.ck[0].status).toBe(status); // a stale link never revives the attempt
    }
  });
  it('SINGLE USE: the first redeem claims; a repeat inside the short retry window answers the same owner; later it is "used"', async () => {
    const b = mk();
    stub(b.svc);
    expect(await b.svc.redeem(T)).toMatchObject({ retried: false });
    expect(await b.svc.redeem(T)).toMatchObject({ retried: true });
    b.em[0].redeemedAt = new Date(Date.now() - 60 * 60_000);
    await expect(b.svc.redeem(T)).rejects.toThrow(/already used/);
    expect(await b.svc.peek(T)).toEqual({ valid: false, reason: 'used' });
    expect(b.ev.filter((e) => e.eventKey === 'link_redeemed')).toHaveLength(1);
  });
  it('CONCURRENT redeems claim the link exactly once', async () => {
    const b = mk();
    stub(b.svc);
    const r: any[] = await Promise.all([b.svc.redeem(T), b.svc.redeem(T), b.svc.redeem(T)]);
    expect(r.filter((x) => !x.retried)).toHaveLength(1);
    expect(b.ev.filter((e) => e.eventKey === 'link_redeemed')).toHaveLength(1);
  });
  it('REVALIDATION: nothing purchasable -> clear 410 ITEMS_UNAVAILABLE and the link is NOT spent', async () => {
    const b = mk();
    stub(b.svc, [{ productId: 'p1', productVariationId: 'v1', name: 'Bike', available: false, reason: 'unavailable', quantity: 0 }]);
    const err: any = await b.svc.redeem(T).catch((e) => e);
    expect(err).toBeInstanceOf(GoneException);
    expect(err.getResponse()).toMatchObject({ code: 'ITEMS_UNAVAILABLE', items: [{ name: 'Bike', reason: 'unavailable' }] });
    expect(b.em[0].redeemedAt).toBeNull();
    expect(b.ck[0].redeemedAt).toBeNull();
  });
  it('REVALIDATION: a partly available checkout restores what can be bought and reports the rest and the adjusted quantities', async () => {
    const b = mk();
    stub(b.svc, [
      { productId: 'p1', productVariationId: 'v1', name: 'Bike', available: true, quantity: 1, adjusted: true, unitPrice: 12 },
      { productId: 'p2', productVariationId: null, name: 'Bell', available: false, reason: 'out_of_stock', quantity: 0 },
    ]);
    const r: any = await b.svc.redeem(T);
    expect(r.items.map((i: any) => [i.name, i.available, i.reason ?? null])).toEqual([['Bike', true, null], ['Bell', false, 'out_of_stock']]);
    expect(b.quote).toHaveBeenCalledWith(expect.objectContaining({
      items: [{ productId: 'p1', productVariationId: 'v1', quantity: 1 }],
    }));
  });
});

describe('admin actions: manual send, retry, disable', () => {
  const idle = new Date(Date.now() - 3 * H);
  const base = (o: any = {}) => ({ id: 'c1', attemptKey: KEY, status: 'ACTIVE', customerId: 'u1', contactEmail: null, emailsSent: 0, lastActivityAt: idle, nextEmailAt: new Date(), ...o });

  it('queues exactly one manual e-mail, stops the automatic schedule, and writes an audit entry', async () => {
    const b = build({ checkouts: [base()] });
    expect(await b.svc.queueManualSend('c1', 'admin1')).toEqual({ queued: true, sequence: 1 });
    expect(b.em[0]).toMatchObject({ trigger: 'manual', status: 'PENDING', sequence: 1 });
    expect(b.ck[0].nextEmailAt).toBeNull();
    expect(b.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'incomplete_checkout.send_recovery', actorId: 'admin1', module: 'incomplete_checkouts' }));
  });
  it('a double click / concurrent request queues once', async () => {
    const b = build({ checkouts: [base()] });
    const r = await Promise.allSettled([b.svc.queueManualSend('c1', 'a'), b.svc.queueManualSend('c1', 'a')]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect((r.find((x) => x.status === 'rejected') as any).reason).toBeInstanceOf(ConflictException);
    expect(b.em).toHaveLength(1);
  });
  it.each([
    ['completed', { status: 'COMPLETED' }, []],
    ['expired', { status: 'EXPIRED' }, []],
    ['disabled', { status: 'DISABLED' }, []],
    ['limit reached', { emailsSent: 2 }, []],
    ['customer still active in checkout', { lastActivityAt: new Date() }, []],
    ['an e-mail already queued', {}, [{ id: 'e1', checkoutId: 'c1', sequence: 1, status: 'PENDING', outcomeUnknown: false }]],
    ['an earlier delivery has an UNKNOWN outcome', {}, [{ id: 'e1', checkoutId: 'c1', sequence: 1, status: 'FAILED', outcomeUnknown: true }]],
    ['recipient inside the cooldown', {}, [{ id: 'e1', checkoutId: 'c0', sequence: 1, status: 'SENT', sentAt: new Date(Date.now() - H), outcomeUnknown: false }]],
  ])('refuses a manual send: %s', async (_n, over: any, emails: any[]) => {
    const b = build({ checkouts: [base(over), { ...base(), id: 'c0', attemptKey: KEY2, status: 'COMPLETED' }], emails });
    await expect(b.svc.queueManualSend('c1', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(b.em.filter((e) => e.trigger === 'manual')).toHaveLength(0);
  });
  it('an unknown checkout is a 404', async () => {
    await expect(build().svc.queueManualSend('nope', 'a')).rejects.toBeInstanceOf(NotFoundException);
  });

  const failed = (o: any = {}) => ({ id: 'e1', checkoutId: 'c1', sequence: 1, status: 'FAILED', outcomeUnknown: false, attempts: 3, ...o });
  it('retries a FAILED e-mail that was definitely not delivered (same row, back to PENDING, audited)', async () => {
    const b = build({ checkouts: [base()], emails: [failed()] });
    expect(await b.svc.retryEmail('e1', 'admin1')).toEqual({ retried: true });
    expect(b.em[0]).toMatchObject({ status: 'PENDING', attempts: 0, sendStartedAt: null, claimToken: null });
    expect(b.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'incomplete_checkout.retry_email' }));
  });
  it('REFUSES to retry an UNKNOWN outcome (it may already have been delivered) - in the service and in the conditional write', async () => {
    const b = build({ checkouts: [base()], emails: [failed({ outcomeUnknown: true })] });
    await expect(b.svc.retryEmail('e1', 'a')).rejects.toThrow(/outcome is unknown/);
    expect(b.em[0].status).toBe('FAILED');
    // even if the read were stale, the UPDATE itself requires outcomeUnknown=false
    const stale = await b.prisma.incompleteCheckoutEmail.updateMany({ where: { id: 'e1', status: 'FAILED', outcomeUnknown: false }, data: { status: 'PENDING' } });
    expect(stale.count).toBe(0);
  });
  it.each([
    ['the attempt is completed', { status: 'COMPLETED' }, []],
    ['another message is in flight', {}, [{ id: 'e2', checkoutId: 'c1', sequence: 2, status: 'SENDING', outcomeUnknown: false }]],
    ['another message has an unknown outcome', {}, [{ id: 'e2', checkoutId: 'c1', sequence: 2, status: 'FAILED', outcomeUnknown: true }]],
  ])('REFUSES to retry when %s', async (_n, over: any, others: any[]) => {
    const b = build({ checkouts: [base(over)], emails: [failed(), ...others] });
    await expect(b.svc.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(b.em[0].status).toBe('FAILED');
  });
  it('a double retry queues once; a SENT or unknown e-mail id is refused / 404', async () => {
    const b = build({ checkouts: [base()], emails: [failed()] });
    const r = await Promise.allSettled([b.svc.retryEmail('e1', 'a'), b.svc.retryEmail('e1', 'a')]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    await expect(build().svc.retryEmail('nope', 'a')).rejects.toBeInstanceOf(NotFoundException);
    const sent = build({ checkouts: [base()], emails: [failed({ status: 'SENT' })] });
    await expect(sent.svc.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
  });

  it('disable stops recovery for good, cancels queued e-mails, never marks anything completed, and is idempotent', async () => {
    const b = build({ checkouts: [base()], emails: [{ id: 'e1', checkoutId: 'c1', sequence: 1, status: 'PENDING', outcomeUnknown: false }] });
    expect(await b.svc.disable('c1', 'admin1')).toEqual({ disabled: true });
    expect(b.ck[0]).toMatchObject({ status: 'DISABLED', disabledById: 'admin1', closedReason: 'disabled_by_admin', nextEmailAt: null });
    expect(b.ck[0].completedAt).toBeUndefined();
    expect(b.em[0]).toMatchObject({ status: 'CANCELLED', lastError: 'disabled_by_admin' });
    expect(await b.svc.disable('c1', 'admin1')).toEqual({ disabled: true });
    expect(b.audit.record).toHaveBeenCalledTimes(1);
  });
  it('a completed attempt cannot be disabled; an unknown id is a 404', async () => {
    const b = build({ checkouts: [base({ status: 'COMPLETED' })] });
    await expect(b.svc.disable('c1', 'a')).rejects.toBeInstanceOf(ConflictException);
    await expect(b.svc.disable('nope', 'a')).rejects.toBeInstanceOf(NotFoundException);
  });
  it('an audit-log outage never fails the action', async () => {
    const b = build({ checkouts: [base()] });
    b.audit.record.mockRejectedValueOnce(new Error('audit down'));
    await expect(b.svc.disable('c1', 'a')).resolves.toEqual({ disabled: true });
  });
});
