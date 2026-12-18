/* eslint-disable @typescript-eslint/no-explicit-any */
import { AbandonedCartDispatcher, safeError } from './abandoned-cart.dispatcher';
import { DEFAULT_SETTINGS } from './abandoned-cart.settings';
import { PermanentSendError, ProviderAuthError, TemporarySendError, UnknownOutcomeError } from '../newsletter/messaging.service';
import { table } from './abandoned-cart.testkit';

const SETTINGS = { ...DEFAULT_SETTINGS, enabled: true };
const ACT = new Date('2026-01-01T08:00:00Z');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const item = (o: any = {}) => ({
  productId: 'p1', productVariationId: 'v1', quantity: 2,
  product: { name: 'Bike <script>', isActive: true, isPublished: true, variations: [{ id: 'v1', productId: 'p1', price: 10, salePrice: null, inventory: { quantity: 5 } }] },
  productVariation: { id: 'v1', productId: 'p1', price: 10, salePrice: null, inventory: { quantity: 5 } },
  ...o,
});

function build(o: {
  consent?: string; suppressed?: boolean; orders?: any[]; cartUpdated?: Date; emailsSent?: number; items?: any[]; send?: any;
  email?: string | null; status?: string; attempts?: number; row?: any;
} = {}) {
  const ctl = { dbDown: false };
  const rec: any = {
    id: 'r1', status: o.status ?? 'ABANDONED', customerId: 'u1', cartActivityAt: ACT, emailsSent: o.emailsSent ?? 0, nextEmailAt: null, closedReason: null, lastEmailAt: null,
    itemsSnapshot: [{ productId: 'p1', productVariationId: 'v1', quantity: 2, name: 'Bike' }],
    customer: { name: 'Jo <b>Doe</b>', email: o.email === undefined ? 'jo@example.com' : o.email, isActive: true, role: 'CUSTOMER' },
    cart: { updatedAt: o.cartUpdated ?? ACT, items: o.items ?? [item()] },
  };
  const row: any = {
    id: 'e1', recoveryId: 'r1', recovery: rec, trigger: 'auto', status: 'SENDING', claimToken: 'tok', attempts: o.attempts ?? 1,
    tokenHash: null, tokenExpiresAt: null, lastError: null, providerMessageId: null, sentAt: null,
    claimedAt: new Date(), leaseExpiresAt: new Date(Date.now() + 120_000), sendStartedAt: null, outcomeUnknown: false, nextAttemptAt: new Date(),
    ...(o.row ?? {}),
  };
  const emails = table([row], { failWrites: () => ctl.dbDown });
  const recoveries = table([rec], { failWrites: () => ctl.dbDown });
  const orders = table(o.orders ?? []);
  const prisma: any = {
    abandonedCartEmail: emails,
    abandonedCartRecovery: recoveries,
    order: orders,
    subscriber: { findMany: jest.fn(async () => (o.consent === 'none' ? [] : [{ consentStatus: o.consent ?? 'OPTED_IN' }])) },
    $transaction: jest.fn(async (fn: any) => {
      if (ctl.dbDown) throw new Error('database unavailable');
      return fn(prisma);
    }),
  };
  const settings: any = { get: jest.fn(async () => SETTINGS) };
  const consent: any = {
    suppressedSet: jest.fn(async (_c: string, t: string[]) => new Set(o.suppressed ? t : [])),
    buildLinks: jest.fn(() => ({ pageUrl: 'https://shop.test/unsubscribe?t=x', oneClickUrl: null })),
    webBaseUrl: jest.fn(() => 'https://shop.test'),
    footerAddress: jest.fn(() => undefined),
  };
  const send = o.send ?? jest.fn(async () => ({ providerMessageId: 'm1' }));
  const messaging: any = { isConfigured: jest.fn(() => true), send };
  const service: any = { maintain: jest.fn() };
  const d = new AbandonedCartDispatcher(prisma, service, settings, consent, messaging);
  d.sleep = async () => undefined; // no real waiting between save retries
  return { d, row, rec, prisma, send, consent, ctl };
}

describe('sending a recovery e-mail', () => {
  it('sends once, stores ONLY the token hash, links to a fragment (not the query string), marks SENT and schedules the follow-up', async () => {
    const { d, row, rec, send } = build();
    expect(await d.processOne('e1', 'tok')).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const [channel, to, subject, html, opts] = send.mock.calls[0];
    expect([channel, to]).toEqual(['EMAIL', 'jo@example.com']);
    expect(subject).toMatch(/cart/i);
    const token = /#t=([A-Za-z0-9_-]{43})/.exec(html)![1];
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.tokenHash).not.toContain(token);
    expect(html).toContain('https://shop.test/cart/recover#t=');
    expect(html).not.toContain('?t=');
    expect(opts.unsubscribe.pageUrl).toContain('/unsubscribe'); // the existing unsubscribe link + List-Unsubscribe header
    expect(row.status).toBe('SENT');
    expect(row.providerMessageId).toBe('m1');
    expect(row.sendStartedAt).toBeInstanceOf(Date);
    expect(row.tokenExpiresAt.getTime()).toBeGreaterThan(Date.now() + 6.9 * 86_400_000); // 7 days
    expect(rec.emailsSent).toBe(1);
    expect(rec.nextEmailAt).toBeInstanceOf(Date); // follow-up (max 2)
  });
  it('escapes customer/product text and promises no price, discount or stock', async () => {
    const { d, send } = build();
    await d.processOne('e1', 'tok');
    const html: string = send.mock.calls[0][3];
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toMatch(/৳|\$|price:|discount|in stock|% off/i);
  });
  it('the last allowed e-mail leaves no follow-up scheduled', async () => {
    const { d, rec } = build({ emailsSent: 1 });
    await d.processOne('e1', 'tok');
    expect(rec.emailsSent).toBe(2);
    expect(rec.nextEmailAt).toBeNull();
  });
  it('DUPLICATE PREVENTION: a worker that no longer owns the claim sends nothing', async () => {
    const { d, send, row } = build();
    row.claimToken = 'someone-else';
    expect(await d.processOne('e1', 'tok')).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
  it('DUPLICATE PREVENTION: processing the same row twice sends once (second sees status SENT)', async () => {
    const { d, send, row } = build();
    await d.processOne('e1', 'tok');
    expect(row.status).toBe('SENT');
    expect(await d.processOne('e1', 'tok')).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('send-time re-checks (nothing is sent, and the reason is recorded)', () => {
  it.each([
    ['opted out (suppressed)', { suppressed: true }, 'CANCELLED', 'opted_out'],
    ['consent withdrawn', { consent: 'WITHDRAWN' }, 'CANCELLED', 'opted_out'],
    ['never consented', { consent: 'none' }, 'CANCELLED', 'no_marketing_consent'],
    ['no valid address', { email: null }, 'CANCELLED', 'no_valid_email'],
    ['limit reached', { emailsSent: 2 }, 'CANCELLED', 'limit_reached'],
    ['converted into an order of the same product', { orders: [{ customerId: 'u1', createdAt: new Date('2026-01-01T09:00:00Z'), status: 'PENDING', items: [{ productId: 'p1' }] }] }, 'CANCELLED', 'order_placed'],
    ['cart changed again', { cartUpdated: new Date('2026-01-01T09:00:00Z') }, 'CANCELLED', 'cart_changed'],
    ['cart emptied / items unavailable', { items: [] }, 'CANCELLED', 'no_valid_items'],
    ['recovery disabled', { status: 'DISABLED' }, 'CANCELLED', 'recovery_not_active'],
  ])('%s', async (_n, opts: any, status, reason) => {
    const { d, send, row } = build(opts);
    expect(await d.processOne('e1', 'tok')).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(row.status).toBe(status);
    expect(row.lastError).toBe(reason);
    expect(row.tokenHash).toBeNull(); // no token is ever created for an e-mail that is not sent
    expect(row.sendStartedAt).toBeNull();
  });
  it('a cart that converted closes the whole recovery', async () => {
    const { d, rec } = build({ orders: [{ customerId: 'u1', createdAt: new Date('2026-01-01T09:00:00Z'), status: 'COMPLETED', items: [{ productId: 'p1' }] }] });
    await d.processOne('e1', 'tok');
    expect(rec).toMatchObject({ status: 'CLOSED', closedReason: 'order_placed' });
  });
});

describe('order conversion is judged against THIS cart (an unrelated order does not close it; a later-cancelled one still does)', () => {
  const later = new Date('2026-01-01T09:00:00Z');
  it('an order of a different product does not stop the recovery e-mail', async () => {
    const { d, send, rec } = build({ orders: [{ customerId: 'u1', createdAt: later, status: 'PENDING', items: [{ productId: 'other' }] }] });
    expect(await d.processOne('e1', 'tok')).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(rec.status).toBe('ABANDONED');
  });
  it('a later-CANCELLED order of the same product still closes the recovery: checkout was completed, so no abandoned-cart e-mail is sent', async () => {
    const { d, send, rec } = build({ orders: [{ customerId: 'u1', createdAt: later, status: 'CANCELLED', items: [{ productId: 'p1' }] }] });
    await d.processOne('e1', 'tok');
    expect(send).not.toHaveBeenCalled();
    expect(rec).toMatchObject({ status: 'CLOSED', closedReason: 'order_placed' });
  });
  it('another customer\'s order never counts', async () => {
    const { d, send } = build({ orders: [{ customerId: 'someone-else', createdAt: later, status: 'PENDING', items: [{ productId: 'p1' }] }] });
    expect(await d.processOne('e1', 'tok')).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('an order placed BEFORE the cart went inactive does not count', async () => {
    const { d, send } = build({ orders: [{ customerId: 'u1', createdAt: new Date('2025-12-31T09:00:00Z'), status: 'PENDING', items: [{ productId: 'p1' }] }] });
    expect(await d.processOne('e1', 'tok')).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('cart lines with a NULL variation id (same resolution as checkout)', () => {
  const nullLine = (variations: any[]) =>
    item({ productVariationId: null, productVariation: null, product: { name: 'Simple', isActive: true, isPublished: true, variations } });
  it('a product with exactly one variation is recoverable: it is e-mailed', async () => {
    const { d, send } = build({ items: [nullLine([{ id: 'v9', productId: 'p1', price: 7, salePrice: null, inventory: { quantity: 3 } }])] });
    expect(await d.processOne('e1', 'tok')).toBe(true);
    expect(send.mock.calls[0][3]).toContain('Simple');
  });
  it('a product with several variations and no choice cannot be priced: excluded, nothing is sent', async () => {
    const { d, send, row } = build({
      items: [nullLine([{ id: 'a', productId: 'p1', price: 1, salePrice: null, inventory: { quantity: 3 } }, { id: 'b', productId: 'p1', price: 2, salePrice: null, inventory: { quantity: 3 } }])],
    });
    expect(await d.processOne('e1', 'tok')).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(row.lastError).toBe('no_valid_items');
  });
  it('a product with no variation at all, or an out-of-stock sole variation, is excluded', async () => {
    for (const vars of [[], [{ id: 'v9', productId: 'p1', price: 7, salePrice: null, inventory: { quantity: 0 } }], [{ id: 'v9', productId: 'p1', price: 7, salePrice: null, inventory: null }]]) {
      const { d, send, row } = build({ items: [nullLine(vars)] });
      expect(await d.processOne('e1', 'tok')).toBe(false);
      expect(send).not.toHaveBeenCalled();
      expect(row.lastError).toBe('no_valid_items');
    }
  });
});

describe('failure handling and retry (only PROVEN not-sent failures are re-queued)', () => {
  it('a temporary SMTP error (provider did not accept) goes back to PENDING with a back-off and a secret-free reason', async () => {
    const { d, row, rec } = build({ send: jest.fn(async () => { throw new TemporarySendError('connect ECONNREFUSED for jo@example.com https://smtp.x/y?key=SECRET'); }) });
    expect(await d.processOne('e1', 'tok')).toBe(false);
    expect(row.status).toBe('PENDING');
    expect(row.sendStartedAt).toBeNull(); // not sent: a later attempt starts clean
    expect(row.outcomeUnknown).toBe(false);
    expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect(row.lastError).not.toContain('jo@example.com');
    expect(row.lastError).not.toContain('SECRET');
    expect(rec.emailsSent).toBe(0);
  });
  it('rejected credentials are retried (nothing was accepted)', async () => {
    const { d, row } = build({ send: jest.fn(async () => { throw new ProviderAuthError('535 bad login'); }) });
    await d.processOne('e1', 'tok');
    expect(row.status).toBe('PENDING');
  });
  it('gives up after the maximum attempts and stops automatic sends for that cart', async () => {
    const { d, row, rec } = build({ attempts: 4, send: jest.fn(async () => { throw new TemporarySendError('temp'); }) });
    await d.processOne('e1', 'tok');
    expect(row.status).toBe('FAILED');
    expect(row.outcomeUnknown).toBe(false); // a retryable failure: the admin may retry it
    expect(rec.nextEmailAt).toBeNull();
  });
  it('permanent rejection -> FAILED, retryable by an admin (it was not delivered)', async () => {
    const a = build({ send: jest.fn(async () => { throw new PermanentSendError('550 no such user'); }) });
    await a.d.processOne('e1', 'tok');
    expect(a.row.status).toBe('FAILED');
    expect(a.row.outcomeUnknown).toBe(false);
  });
  it('UNKNOWN provider outcome -> FAILED + outcomeUnknown, never PENDING, never re-sent; the cart gets no further automatic e-mail', async () => {
    const b = build({ send: jest.fn(async () => { throw new UnknownOutcomeError('socket closed after DATA'); }) });
    expect(await b.d.processOne('e1', 'tok')).toBe(false);
    expect(b.row.status).toBe('FAILED');
    expect(b.row.outcomeUnknown).toBe(true);
    expect(b.row.lastError).toMatch(/Outcome unknown/);
    expect(b.row.claimToken).toBe('tok'); // kept so a late success report can still resolve it
    expect(b.rec.nextEmailAt).toBeNull();
    expect(b.send).toHaveBeenCalledTimes(1);
  });
  it('an UNEXPLAINED error from the provider layer is treated as unknown, not retried', async () => {
    const { d, row, send } = build({ send: jest.fn(async () => { throw new TypeError('Cannot read properties of undefined'); }) });
    await d.processOne('e1', 'tok');
    expect(row.status).toBe('FAILED');
    expect(row.outcomeUnknown).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('unsubscribe not configured -> retry later, never an e-mail without the unsubscribe link', async () => {
    const { d, row, send, consent } = build();
    consent.buildLinks = jest.fn(() => null);
    await d.processOne('e1', 'tok');
    expect(send).not.toHaveBeenCalled();
    expect(row.status).toBe('PENDING');
  });
  it('safeError strips addresses and URLs and bounds length', () => {
    expect(safeError(new Error('bad a@b.co at https://x.y/z?t=1'))).toBe('bad [address] at [url]');
    expect(safeError('x'.repeat(1000)).length).toBe(200);
  });
});

describe('SMTP accepted, then the database fails (the e-mail must NEVER be sent twice)', () => {
  it('result cannot be saved: the row is NOT reset to PENDING, the message id is kept, and the save is retried later', async () => {
    const ctlRef: any = {};
    const send = jest.fn(async () => { ctlRef.ctl.dbDown = true; return { providerMessageId: 'msg-42' }; });
    const { d, row, rec, ctl } = build({ send });
    ctlRef.ctl = ctl;
    expect(await d.processOne('e1', 'tok')).toBe(true); // it WAS sent
    expect(send).toHaveBeenCalledTimes(1);
    expect(row.status).toBe('SENDING'); // not PENDING, not FAILED: unresolved but never queued
    expect(row.sendStartedAt).toBeInstanceOf(Date);
    expect(rec.emailsSent).toBe(0);

    // while the database is still down, ticks neither resend nor flip the row, even with an expired lease
    row.leaseExpiresAt = new Date(Date.now() - 1000);
    await d.retryUnfinalized(); // still failing: logged, stays parked
    await d.recoverExpiredLeases(new Date()).catch(() => undefined); // the DB is down, so the sweep cannot write anything either
    expect(row.status).toBe('SENDING');

    // database back; the sweep itself must now skip the parked row even though its lease is expired
    ctl.dbDown = false;
    expect(await d.recoverExpiredLeases(new Date())).toEqual({ requeued: 0, unknown: 0 });
    expect(row.status).toBe('SENDING');
    ctl.dbDown = true;

    // database back again: the parked result is saved with the ORIGINAL provider message id
    ctl.dbDown = false;
    await d.retryUnfinalized();
    expect(row).toMatchObject({ status: 'SENT', providerMessageId: 'msg-42', claimToken: null });
    expect(rec.emailsSent).toBe(1);
    await d.retryUnfinalized(); // nothing parked any more
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('a transient database error while saving is retried immediately and the e-mail is still sent once', async () => {
    let fails = 1;
    const { d, row, rec, prisma, send } = build();
    const original = prisma.$transaction;
    prisma.$transaction = jest.fn(async (fn: any) => { if (fails-- > 0) throw new Error('connection reset'); return original(fn); });
    expect(await d.processOne('e1', 'tok')).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(row.status).toBe('SENT');
    expect(rec.emailsSent).toBe(1);
  });
  it('the row and the counters are written in ONE transaction (no SENT row without its counter)', async () => {
    const { d, prisma } = build();
    await d.processOne('e1', 'tok');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
  it('an unexpected error after the provider call is an unknown outcome, never a re-queue', async () => {
    const { d, row, send } = build({ send: jest.fn(async () => { throw new Error('socket hang up'); }) });
    await d.processOne('e1', 'tok');
    expect(row.status).toBe('FAILED');
    expect(row.outcomeUnknown).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('an error BEFORE the provider is called (e.g. database read) is safe to retry later', async () => {
    const { d, row, prisma, send } = build();
    prisma.subscriber.findMany = jest.fn(async () => { throw new Error('read failed'); });
    expect(await d.processOne('e1', 'tok')).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(row).toMatchObject({ status: 'PENDING', claimToken: null, sendStartedAt: null });
  });
});

describe('lease: a slow ACTIVE sender is not a dead sender', () => {
  it('heartbeat keeps the lease alive: sweeps during a slow send leave the row alone, and it ends SENT', async () => {
    const send = jest.fn(async () => { await wait(220); return { providerMessageId: 'slow' }; });
    const { d, row } = build({ send });
    d.sendLeaseMs = 60;
    d.heartbeatMs = 15;
    const run = d.processOne('e1', 'tok');
    const seen = new Set<string>();
    for (let i = 0; i < 7; i++) {
      await wait(25);
      await d.recoverExpiredLeases(new Date());
      seen.add(`${row.status}/${row.outcomeUnknown}`);
    }
    expect(await run).toBe(true);
    expect([...seen]).toEqual(['SENDING/false']);
    expect(row.status).toBe('SENT');
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('a DEAD sender (lease ran out after the provider call began) becomes FAILED + unknown, never PENDING', async () => {
    const { d, row, rec } = build({ row: { sendStartedAt: new Date(Date.now() - 600_000), leaseExpiresAt: new Date(Date.now() - 1000) } });
    const r = await d.recoverExpiredLeases(new Date());
    expect(r).toEqual({ requeued: 0, unknown: 1 });
    expect(row).toMatchObject({ status: 'FAILED', outcomeUnknown: true });
    expect(row.lastError).toMatch(/outcome unknown/i);
    expect(rec.nextEmailAt).toBeNull();
  });
  it('a sender that died BEFORE the provider call (sendStartedAt null) is safely queued again', async () => {
    const { d, row } = build({ row: { leaseExpiresAt: new Date(Date.now() - 1000) } });
    const r = await d.recoverExpiredLeases(new Date());
    expect(r).toEqual({ requeued: 1, unknown: 0 });
    expect(row).toMatchObject({ status: 'PENDING', claimToken: null, sendStartedAt: null });
  });
  it('a row still inside its lease is never touched, however old its claim is', async () => {
    const { d, row } = build({ row: { claimedAt: new Date(Date.now() - 3_600_000), sendStartedAt: new Date(Date.now() - 3_000_000), leaseExpiresAt: new Date(Date.now() + 60_000) } });
    expect(await d.recoverExpiredLeases(new Date())).toEqual({ requeued: 0, unknown: 0 });
    expect(row.status).toBe('SENDING');
  });
  it('a pre-lease SENDING row (no lease column value) older than 15 minutes is treated as unknown, not re-sent', async () => {
    const { d, row } = build({ row: { leaseExpiresAt: null, claimedAt: new Date(Date.now() - 20 * 60_000) } });
    await d.recoverExpiredLeases(new Date());
    expect(row).toMatchObject({ status: 'FAILED', outcomeUnknown: true });
  });
  it('BEGIN-SEND is refused once a sweeper took the row: nothing is sent', async () => {
    const { d, send, row } = build({ row: { leaseExpiresAt: new Date(Date.now() - 1000) } });
    expect(await d.processOne('e1', 'tok')).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(row.sendStartedAt).toBeNull();
  });
  it('a slow sender whose lease was swept (heartbeat lost) still resolves its row to SENT when it finishes: no stuck unknown, no duplicate', async () => {
    const send = jest.fn(async () => { await wait(120); return { providerMessageId: 'late' }; });
    const { d, row, rec } = build({ send });
    d.sendLeaseMs = 30;
    d.heartbeatMs = 1_000_000; // heartbeat effectively off
    const run = d.processOne('e1', 'tok');
    await wait(70);
    await d.recoverExpiredLeases(new Date());
    expect(row).toMatchObject({ status: 'FAILED', outcomeUnknown: true }); // flagged while the send was still in flight
    expect(await run).toBe(true);
    expect(row).toMatchObject({ status: 'SENT', outcomeUnknown: false, providerMessageId: 'late' });
    expect(rec.emailsSent).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('concurrent send / retry attempts', () => {
  it('two workers processing the same claim concurrently: the provider is called exactly once', async () => {
    const send = jest.fn(async () => { await wait(20); return { providerMessageId: 'm' }; });
    const { d, row, rec } = build({ send });
    const [a, b] = await Promise.all([d.processOne('e1', 'tok'), d.processOne('e1', 'tok')]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(row.status).toBe('SENT');
    expect(rec.emailsSent).toBe(1);
  });
  it('a worker holding a DIFFERENT claim token sends nothing', async () => {
    const { d, send } = build();
    expect(await d.processOne('e1', 'other-token')).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
  it('after a successful send, a later duplicate attempt (stale queue entry) sends nothing', async () => {
    const { d, send } = build();
    await d.processOne('e1', 'tok');
    expect(await d.processOne('e1', 'tok')).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('scheduler pass', () => {
  it('overlapping runs in one process are skipped', async () => {
    const { d, prisma } = build();
    let release!: () => void;
    prisma.$transaction = jest.fn(() => new Promise((r) => { release = () => r({}); }));
    prisma.$queryRaw = jest.fn(async () => []);
    const first = d.tick();
    await new Promise((r) => setImmediate(r));
    expect(await d.tick()).toEqual({ skipped: 'overlap', sent: 0 });
    release();
    await first;
  });
  it('the cross-instance advisory lock: an instance that does not get it skips maintenance', async () => {
    const { d, prisma, row } = build();
    const maintain = jest.fn();
    (d as any).service.maintain = maintain;
    prisma.$transaction = jest.fn(async (fn: any) => fn({ $queryRaw: async () => [{ locked: false }] }));
    prisma.$queryRaw = jest.fn(async () => []);
    const r: any = await d.tick();
    expect(maintain).not.toHaveBeenCalled();
    expect(r.maintained).toEqual({ skipped: 'locked' });
    expect(row.status).toBe('SENDING');
  });
  it('claims ONE row with FOR UPDATE SKIP LOCKED and a lease, clearing any stale sendStartedAt', async () => {
    const { d, prisma } = build();
    prisma.$queryRaw = jest.fn(async () => [{ id: 'e1' }]);
    const rows = await d.claim(1, new Date());
    expect(rows).toHaveLength(1);
    const sql = (prisma.$queryRaw.mock.calls[0][0].strings as string[]).join('?');
    expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(sql).toMatch(/"status" = 'PENDING'/);
    expect(sql).toMatch(/"leaseExpiresAt"/);
    expect(sql).toMatch(/"sendStartedAt" = NULL/);
  });
});
