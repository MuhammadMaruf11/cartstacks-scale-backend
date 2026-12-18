/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  PermanentSendError,
  ProviderAuthError,
  TemporarySendError,
  UnknownOutcomeError,
} from '../newsletter/messaging.service';
import { matches, table } from '../abandoned-carts/abandoned-cart.testkit';
import { IncompleteCheckoutDispatcher } from './incomplete-checkout.dispatcher';
import { DEFAULT_SETTINGS } from './incomplete-checkout.settings';

const SETTINGS = { ...DEFAULT_SETTINGS, enabled: true };
const H = 3_600_000;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function build(
  o: {
    consent?: string;
    suppressed?: boolean;
    order?: any;
    emailsSent?: number;
    lines?: any[];
    send?: any;
    email?: string | null;
    status?: string;
    attempts?: number;
    row?: any;
    lastActivityHoursAgo?: number;
    startedHoursAgo?: number;
    latestSentAt?: Date | null;
    configured?: boolean;
    guest?: boolean;
  } = {},
) {
  const ctl = { dbDown: false };
  const rec: any = {
    id: 'c1',
    attemptKey: 'KEY-0123456789abcdef',
    status: o.status ?? 'ACTIVE',
    customerId: o.guest ? null : 'u1',
    contactEmail: o.guest
      ? o.email === undefined
        ? 'guest@example.com'
        : o.email
      : null,
    contactPhone: null,
    startedAt: new Date(Date.now() - (o.startedHoursAgo ?? 3) * H),
    lastActivityAt: new Date(Date.now() - (o.lastActivityHoursAgo ?? 2) * H),
    lastEmailAt: null,
    emailsSent: o.emailsSent ?? 0,
    nextEmailAt: null,
    redeemedAt: null,
    recoveredFromId: null,
    closedReason: null,
    closedAt: null,
    itemsSnapshot: [
      { productId: 'p1', productVariationId: 'v1', quantity: 2, name: 'Bike' },
    ],
    customer: o.guest
      ? null
      : {
          name: 'Jo <b>Doe</b>',
          email: o.email === undefined ? 'jo@example.com' : o.email,
          phone: null,
          isActive: true,
          role: 'CUSTOMER',
        },
  };
  const row: any = {
    id: 'e1',
    checkoutId: 'c1',
    sequence: 1,
    checkout: rec,
    trigger: 'auto',
    status: 'SENDING',
    claimToken: 'tok',
    attempts: o.attempts ?? 1,
    tokenHash: null,
    tokenExpiresAt: null,
    lastError: null,
    providerMessageId: null,
    sentAt: null,
    claimedAt: new Date(),
    leaseExpiresAt: new Date(Date.now() + 120_000),
    sendStartedAt: null,
    outcomeUnknown: false,
    nextAttemptAt: new Date(),
    ...(o.row ?? {}),
  };
  const emails: any = table([row], { failWrites: () => ctl.dbDown });
  emails.findFirst = jest.fn(async () =>
    o.latestSentAt ? { sentAt: o.latestSentAt } : null,
  );
  const checkouts = table([rec], { failWrites: () => ctl.dbDown });
  const prisma: any = {
    incompleteCheckoutEmail: emails,
    incompleteCheckout: checkouts,
    subscriber: {
      findMany: jest.fn(async () =>
        o.consent === 'none'
          ? []
          : [{ consentStatus: o.consent ?? 'OPTED_IN' }],
      ),
    },
    $transaction: jest.fn(async (fn: any) => {
      if (ctl.dbDown) throw new Error('database unavailable');
      return fn(prisma);
    }),
    $queryRaw: jest.fn(async () => []),
  };
  const settings: any = { get: jest.fn(async () => SETTINGS) };
  const consent: any = {
    suppressedSet: jest.fn(
      async (_c: string, t: string[]) => new Set(o.suppressed ? t : []),
    ),
    buildLinks: jest.fn(() => ({
      pageUrl: 'https://shop.test/unsubscribe?t=x',
      oneClickUrl: null,
    })),
    webBaseUrl: jest.fn(() => 'https://shop.test'),
    footerAddress: jest.fn(() => undefined),
  };
  const send = o.send ?? jest.fn(async () => ({ providerMessageId: 'm1' }));
  const messaging: any = {
    isConfigured: jest.fn(() => o.configured !== false),
    send,
  };
  const service: any = {
    maintain: jest.fn(async () => ({})),
    findCompletingOrder: jest.fn(async () => o.order ?? null),
    revalidate: jest.fn(
      async () =>
        o.lines ?? [{ available: true, name: 'Bike <script>', quantity: 2 }],
    ),
    markCompleted: jest.fn(async () => undefined),
    recordEvents: jest.fn(async () => undefined),
  };
  const d = new IncompleteCheckoutDispatcher(
    prisma,
    service,
    settings,
    consent,
    messaging,
  );
  d.sleep = async () => undefined;
  return { d, row, rec, prisma, send, consent, ctl, service, emails };
}

describe('sending an incomplete-checkout recovery e-mail', () => {
  it('sends once, stores ONLY the token hash, links to a fragment, marks SENT, records the event and schedules the follow-up', async () => {
    const { d, row, rec, send, service } = build();
    expect(await d.processOne('e1', 'tok')).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const [channel, to, subject, html, opts] = send.mock.calls[0];
    expect([channel, to]).toEqual(['EMAIL', 'jo@example.com']);
    expect(subject).toBe('Complete your order');
    const token = /#t=([A-Za-z0-9_-]{43})/.exec(html)![1];
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.tokenHash).not.toContain(token);
    expect(html).toContain('https://shop.test/checkout/recover#t=');
    expect(html).not.toContain('?t=');
    expect(html).not.toContain('KEY-0123456789abcdef'); // no attempt id, e-mail or personal data in the URL
    expect(opts.unsubscribe.pageUrl).toContain('/unsubscribe');
    expect(row).toMatchObject({ status: 'SENT', providerMessageId: 'm1' });
    expect(row.sendStartedAt).toBeInstanceOf(Date);
    expect(row.tokenExpiresAt.getTime()).toBeGreaterThan(
      Date.now() + 2.9 * 24 * H,
    );
    expect(rec.emailsSent).toBe(1);
    expect(rec.nextEmailAt).toBeInstanceOf(Date);
    expect(service.recordEvents).toHaveBeenCalledWith(expect.anything(), 'c1', [
      { type: 'email_sent', key: 'email_sent:1' },
    ]);
  });
  it('a guest is mailed at the address they explicitly entered', async () => {
    const { d, send } = build({ guest: true });
    expect(await d.processOne('e1', 'tok')).toBe(true);
    expect(send.mock.calls[0][1]).toBe('guest@example.com');
  });
  it('escapes customer/product text and promises no price, discount or stock', async () => {
    const { d, send } = build();
    await d.processOne('e1', 'tok');
    const html: string = send.mock.calls[0][3];
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>');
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
  it('DUPLICATE PREVENTION: processing the same row twice sends once', async () => {
    const { d, send, row } = build();
    await d.processOne('e1', 'tok');
    expect(row.status).toBe('SENT');
    expect(await d.processOne('e1', 'tok')).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('send-time re-checks (nothing is sent, the reason is recorded, no token is ever created)', () => {
  it.each([
    ['opted out (suppressed)', { suppressed: true }, 'CANCELLED', 'opted_out'],
    ['consent withdrawn', { consent: 'WITHDRAWN' }, 'CANCELLED', 'opted_out'],
    [
      'never consented',
      { consent: 'none' },
      'CANCELLED',
      'no_marketing_consent',
    ],
    [
      'guest without an e-mail',
      { guest: true, email: null },
      'CANCELLED',
      'no_valid_email',
    ],
    ['limit reached', { emailsSent: 2 }, 'CANCELLED', 'limit_reached'],
    [
      'order placed meanwhile',
      {
        order: {
          id: 'o1',
          createdAt: new Date(),
          total: 10,
          status: 'PENDING',
        },
      },
      'CANCELLED',
      'already_completed',
    ],
    [
      'checkout is active again',
      { lastActivityHoursAgo: 0.1 },
      'CANCELLED',
      'checkout_active',
    ],
    ['attempt expired', { startedHoursAgo: 100 }, 'CANCELLED', 'expired'],
    [
      'nothing purchasable left',
      { lines: [{ available: false, name: 'Bike', quantity: 1 }] },
      'CANCELLED',
      'no_valid_items',
    ],
    [
      'recovery disabled for the attempt',
      { status: 'DISABLED' },
      'CANCELLED',
      'recovery_not_active',
    ],
    [
      'recipient inside the cooldown',
      { latestSentAt: new Date(Date.now() - H) },
      'CANCELLED',
      'cooldown',
    ],
  ])('%s', async (_n, opts: any, status, reason) => {
    const { d, send, row } = build(opts);
    expect(await d.processOne('e1', 'tok')).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(row.status).toBe(status);
    expect(row.lastError).toBe(reason);
    expect(row.tokenHash).toBeNull();
    expect(row.sendStartedAt).toBeNull();
  });
  it('a completed order closes the attempt for good (via markCompleted) and the e-mail is cancelled', async () => {
    const order = {
      id: 'o1',
      createdAt: new Date(),
      total: 10,
      status: 'PENDING',
    };
    const { d, service, send } = build({ order });
    await d.processOne('e1', 'tok');
    expect(service.markCompleted).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'c1' }),
      order,
      expect.any(Date),
    );
    expect(send).not.toHaveBeenCalled();
  });
  it('an expired attempt becomes EXPIRED; an attempt with no purchasable items becomes CLOSED', async () => {
    const a = build({ startedHoursAgo: 100 });
    await a.d.processOne('e1', 'tok');
    expect(a.rec).toMatchObject({
      status: 'EXPIRED',
      closedReason: 'expired',
      nextEmailAt: null,
    });
    const b = build({ lines: [] });
    await b.d.processOne('e1', 'tok');
    expect(b.rec).toMatchObject({
      status: 'CLOSED',
      closedReason: 'no_valid_items',
    });
  });
  it('a checkout that is progressing again is not mailed and is re-planned from the new activity', async () => {
    const { d, rec } = build({ lastActivityHoursAgo: 0.1 });
    await d.processOne('e1', 'tok');
    expect(rec.status).toBe('ACTIVE');
    expect(rec.nextEmailAt.getTime()).toBeGreaterThan(Date.now() + 60 * 60_000);
  });
  it('a missing unsubscribe setup (SMTP not configured) is retried later, never sent without an unsubscribe link', async () => {
    const { d, row, send } = build({ configured: false });
    await d.processOne('e1', 'tok');
    expect(send).not.toHaveBeenCalled();
    expect(row).toMatchObject({
      status: 'PENDING',
      lastError: 'unsubscribe_not_configured',
      claimToken: null,
    });
  });
  it('consent is looked up for the account e-mail (signed-in) and the cooldown is per recipient', async () => {
    const { d, prisma, emails } = build();
    await d.processOne('e1', 'tok');
    expect(
      prisma.subscriber.findMany.mock.calls[0][0].where.OR[0].email.equals,
    ).toBe('jo@example.com');
    expect(emails.findFirst.mock.calls[0][0].where.checkout).toEqual({
      customerId: 'u1',
    });
  });
});

describe('provider outcomes', () => {
  it('permanent error -> FAILED (admin may retry), automatic sending for the attempt stops', async () => {
    const { d, row, rec } = build({
      send: jest.fn(async () => {
        throw new PermanentSendError('550 mailbox not found');
      }),
    });
    expect(await d.processOne('e1', 'tok')).toBe(false);
    expect(row).toMatchObject({ status: 'FAILED', outcomeUnknown: false });
    expect(rec.nextEmailAt).toBeNull();
  });
  it('UNKNOWN outcome -> FAILED + outcomeUnknown, called once, never re-queued', async () => {
    const send = jest.fn(async () => {
      throw new UnknownOutcomeError('timeout after request');
    });
    const { d, row, rec } = build({ send });
    await d.processOne('e1', 'tok');
    expect(row).toMatchObject({ status: 'FAILED', outcomeUnknown: true });
    expect(row.lastError).toMatch(/not re-sent automatically/);
    expect(rec.nextEmailAt).toBeNull();
    await d.recoverExpiredLeases(new Date(Date.now() + 10 * 60_000));
    expect(row.status).toBe('FAILED');
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['temporary', TemporarySendError],
    ['provider auth', ProviderAuthError],
  ])(
    '%s error PROVES non-acceptance -> back to PENDING with a delay',
    async (_n, Err: any) => {
      const { d, row } = build({
        send: jest.fn(async () => {
          throw new Err('try later');
        }),
      });
      await d.processOne('e1', 'tok');
      expect(row.status).toBe('PENDING');
      expect(row.sendStartedAt).toBeNull();
      expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    },
  );
  it('an unexplained error after the provider call is an unknown outcome (never retried)', async () => {
    const { d, row, send } = build({
      send: jest.fn(async () => {
        throw new Error('socket hang up');
      }),
    });
    await d.processOne('e1', 'tok');
    expect(row).toMatchObject({ status: 'FAILED', outcomeUnknown: true });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('an error BEFORE the provider call (database read) is safe to retry later', async () => {
    const { d, row, prisma, send } = build();
    prisma.subscriber.findMany = jest.fn(async () => {
      throw new Error('read failed');
    });
    expect(await d.processOne('e1', 'tok')).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(row).toMatchObject({
      status: 'PENDING',
      claimToken: null,
      sendStartedAt: null,
    });
  });
  it('an accepted send whose result cannot be saved is parked, never re-sent, and saved later with the original message id', async () => {
    const send = jest.fn(async () => ({ providerMessageId: 'msg-42' }));
    const { d, row, rec, ctl, prisma } = build({ send });
    const original = prisma.$transaction;
    prisma.$transaction = jest.fn(async (fn: any) => {
      if (ctl.dbDown) throw new Error('database unavailable');
      return original(fn);
    });
    // the DB goes down only once the provider has accepted
    send.mockImplementation(async () => {
      ctl.dbDown = true;
      return { providerMessageId: 'msg-42' };
    });
    expect(await d.processOne('e1', 'tok')).toBe(true);
    expect(row.status).toBe('SENDING');
    row.leaseExpiresAt = new Date(Date.now() - 1000);
    ctl.dbDown = false;
    expect(await d.recoverExpiredLeases(new Date())).toEqual({
      requeued: 0,
      unknown: 0,
    }); // parked rows are skipped by the sweep
    await d.retryUnfinalized();
    expect(row).toMatchObject({
      status: 'SENT',
      providerMessageId: 'msg-42',
      claimToken: null,
    });
    expect(rec.emailsSent).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('the row and the counters are written in ONE transaction', async () => {
    const { d, prisma } = build();
    await d.processOne('e1', 'tok');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe('leases', () => {
  it('a claim that died BEFORE the provider call is safely re-queued; one that died AFTER is FAILED + unknown, never re-queued', async () => {
    const a = build({
      row: { leaseExpiresAt: new Date(Date.now() - 1000), sendStartedAt: null },
    });
    expect(await a.d.recoverExpiredLeases(new Date())).toEqual({
      requeued: 1,
      unknown: 0,
    });
    expect(a.row.status).toBe('PENDING');
    const b = build({
      row: {
        leaseExpiresAt: new Date(Date.now() - 1000),
        sendStartedAt: new Date(Date.now() - 5000),
      },
    });
    expect(await b.d.recoverExpiredLeases(new Date())).toEqual({
      requeued: 0,
      unknown: 1,
    });
    expect(b.row).toMatchObject({ status: 'FAILED', outcomeUnknown: true });
    expect(b.rec.nextEmailAt).toBeNull();
  });
  it('a slow but ACTIVE sender (heartbeat) is not treated as dead', async () => {
    const send = jest.fn(async () => {
      await wait(220);
      return { providerMessageId: 'slow' };
    });
    const { d, row } = build({ send });
    d.sendLeaseMs = 60;
    d.heartbeatMs = 15;
    const run = d.processOne('e1', 'tok');
    const seen = new Set<string>();
    for (let i = 0; i < 7; i++) {
      await wait(25);
      expect(await d.recoverExpiredLeases(new Date())).toEqual({
        requeued: 0,
        unknown: 0,
      });
      seen.add(`${row.status}/${row.outcomeUnknown}`);
    }
    expect(await run).toBe(true);
    expect(seen.has('SENDING/false')).toBe(true);
    expect(
      [...seen].every(
        (state) => state === 'SENDING/false' || state === 'SENT/false',
      ),
    ).toBe(true);
    expect(row.status).toBe('SENT');
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('a lost lease before BEGIN SEND means nothing is sent', async () => {
    const { d, send } = build({
      row: { leaseExpiresAt: new Date(Date.now() - 1000) },
    });
    expect(await d.processOne('e1', 'tok')).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('tick: database-driven scheduling (works with Redis down)', () => {
  it('when the feature is off maintain() STILL runs (it only scrubs finished contact data) and nothing is sent', async () => {
    const { d, service, prisma } = build();
    prisma.$queryRaw = jest.fn(async (q: any) =>
      String(q?.sql ?? q?.strings?.join('') ?? '').includes('pg_try_advisory')
        ? [{ locked: true }]
        : [],
    );
    (d as any).settings.get = jest.fn(async () => ({
      ...SETTINGS,
      enabled: false,
    }));
    const r = await d.tick();
    expect(service.maintain).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ sent: 0 });
  });
  it('runs maintain() under the advisory lock inside one transaction, then claims from the database', async () => {
    const { d, service, prisma } = build();
    prisma.$queryRaw = jest.fn(async (q: any) =>
      String(q?.sql ?? q?.strings?.join('') ?? '').includes('pg_try_advisory')
        ? [{ locked: true }]
        : [],
    );
    const r: any = await d.tick();
    expect(service.maintain).toHaveBeenCalledTimes(1);
    expect(r.sent).toBe(0);
  });
  it('another instance holding the advisory lock skips maintenance', async () => {
    const { d, service, prisma } = build();
    prisma.$queryRaw = jest.fn(async (q: any) =>
      String(q?.sql ?? q?.strings?.join('') ?? '').includes('pg_try_advisory')
        ? [{ locked: false }]
        : [],
    );
    const r: any = await d.tick();
    expect(service.maintain).not.toHaveBeenCalled();
    expect(r.maintained).toEqual({ skipped: 'locked' });
  });
  it('overlapping ticks are refused, and a failing pass never throws', async () => {
    const { d, prisma, service } = build();
    prisma.$queryRaw = jest.fn(async (q: any) =>
      String(q?.sql ?? q?.strings?.join('') ?? '').includes('pg_try_advisory')
        ? [{ locked: true }]
        : [],
    );
    // maintain() now always runs (it also performs the retention scrub), so the failing pass is a failing maintain()
    (service as any).maintain = jest.fn(async () => {
      await wait(20);
      throw new Error('boom');
    });
    const [a, b] = await Promise.all([d.tick(), d.tick()]);
    expect([a.skipped, b.skipped].sort()).toEqual(['error', 'overlap']);
    expect(prisma).toBeDefined();
  });
  it('claim() is one atomic UPDATE ... FOR UPDATE SKIP LOCKED statement', async () => {
    const { d, prisma } = build();
    prisma.$queryRaw = jest.fn(async () => [{ id: 'e1' }]);
    const r = await d.claim(1, new Date());
    expect(r).toHaveLength(1);
    const sql = String(
      (prisma.$queryRaw.mock.calls[0][0] as any).strings.join('?'),
    );
    expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(sql).toMatch(/UPDATE "incomplete_checkout_emails"/);
  });
  it('matches() sanity: the in-memory kit evaluates relation filters used by these specs', () => {
    expect(
      matches(
        { emails: [{ status: 'FAILED' }] },
        { emails: { some: { status: 'FAILED' } } },
      ),
    ).toBe(true);
  });
});
