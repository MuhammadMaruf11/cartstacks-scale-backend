/* eslint-disable @typescript-eslint/no-explicit-any */
import { createFakePrisma } from '../../../test/helpers/fake-prisma';
import { NewsletterEventsHub, hubTuning } from './newsletter-events.hub';
import { computeCounters } from './recipient-status';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup() {
  const prisma: any = createFakePrisma();
  const service: any = {
    findOne: async () => ({ id: 'c1', status: 'PROCESSING' }),
    countersFor: async (id: string) => {
      const [g, r] = [await prisma.newsletterRecipient.groupBy({ by: ['status', 'outcomeUnknown'], where: { campaignId: id } }), 0];
      return computeCounters(g, r);
    },
  };
  const hub = new NewsletterEventsHub(prisma, service);
  const add = (n: number, type = 'CLAIMED', to = 'SENDING') => {
    for (let i = 0; i < n; i++)
      prisma.newsletterRecipientEvent.rows.push({ id: BigInt(prisma.newsletterRecipientEvent.rows.length + 1), campaignId: 'c1', recipientId: `r${i}`, type, fromStatus: 'PENDING', toStatus: to, attempt: 1, reason: null, providerMessageId: null, actorId: null, sourceType: 'SUBSCRIBER', createdAt: new Date(Date.now() - 5000) });
  };
  const collect = (lastId?: string) => {
    const got: any[] = [];
    const sub = hub.subscribe('c1', lastId).subscribe({ next: (m) => got.push(m) });
    return { got, sub };
  };
  return { hub, prisma, add, collect };
}

describe('SSE hub (durable replay)', () => {
  afterEach(() => undefined);

  it('a fresh connection gets a hello with the current cursor and counters, not the history', async () => {
    const { hub, add, collect } = setup();
    add(3);
    const { got, sub } = collect();
    await wait(50);
    expect(got[0]).toMatchObject({ type: 'hello', data: { campaignId: 'c1', cursor: '3', replaying: false } });
    expect(got.filter((m) => m.type === 'recipient')).toHaveLength(0);
    sub.unsubscribe();
    hub.onModuleDestroy();
  });

  it('reconnect with Last-Event-ID replays exactly the missed events, ordered, without duplicates', async () => {
    const { hub, add, collect } = setup();
    add(5);
    const { got, sub } = collect('2');
    await wait(50);
    const ids = got.filter((m) => m.type === 'recipient').map((m) => m.id);
    expect(ids).toEqual(['3', '4', '5']);
    expect(got.find((m) => m.type === 'recipient').data).toMatchObject({ recipientId: 'r2', displayStatus: 'SENDING' });
    sub.unsubscribe();
    hub.onModuleDestroy();
  });

  it('events carry ids only: no e-mail address, no claim token', async () => {
    const { hub, add, collect } = setup();
    add(1);
    const { got, sub } = collect('0');
    await wait(50);
    const json = JSON.stringify(got);
    expect(json).not.toMatch(/@/);
    expect(json).not.toMatch(/claimToken/);
    sub.unsubscribe();
    hub.onModuleDestroy();
  });

  it('closing the connection releases the room (no polling, no memory)', async () => {
    const { hub, add, collect } = setup();
    add(1);
    const { sub } = collect();
    await wait(50);
    expect(hub.stats()).toEqual({ rooms: 1, clients: 1 });
    sub.unsubscribe();
    expect(hub.stats()).toEqual({ rooms: 0, clients: 0 });
    hub.onModuleDestroy();
  });

  it('rejects a malformed cursor by treating it as a fresh connection', () => {
    expect(NewsletterEventsHub.parseCursor('abc')).toBeNull();
    expect(NewsletterEventsHub.parseCursor('42')).toBe(42n);
  });
});

describe('SSE hub: ordering, late commits, duplicates, reconciliation', () => {
  const saved = { ...hubTuning };
  beforeEach(() => Object.assign(hubTuning, { POLL_MS: 20, SWEEP_MS: 40, COUNTERS_MS: 60, LAG_MS: 0 }));
  afterEach(() => Object.assign(hubTuning, saved));
  const ev = (prisma: any, id: number, recipientId: string, extra: Record<string, unknown> = {}) =>
    prisma.newsletterRecipientEvent.rows.push({ id: BigInt(id), campaignId: 'c1', recipientId, type: 'ACCEPTED', fromStatus: 'SENDING', toStatus: 'SENT', attempt: 1, reason: null, providerMessageId: null, actorId: null, sourceType: 'SUBSCRIBER', createdAt: new Date(Date.now() - 2000), ...extra });

  it('an event that COMMITS LATE with a lower id than one already delivered is still delivered (not skipped for good)', async () => {
    const { hub, prisma, collect } = setup();
    ev(prisma, 1, 'r1'); ev(prisma, 2, 'r2');
    const { got, sub } = collect();
    await wait(60);
    ev(prisma, 5, 'r5');                 // id 5 commits first...
    await wait(80);
    expect(got.filter((m) => m.type === 'recipient').map((m) => m.id)).toEqual(['5']);
    ev(prisma, 4, 'r4');                 // ...id 4 (allocated earlier) commits afterwards
    await wait(150);
    const ids = got.filter((m) => m.type === 'recipient').map((m) => m.id);
    expect(ids).toContain('4');
    expect(ids.filter((i) => i === '4')).toHaveLength(1);   // delivered once
    expect(ids.filter((i) => i === '5')).toHaveLength(1);   // 5 is not re-sent by the sweep
    sub.unsubscribe(); hub.onModuleDestroy();
  });

  it('duplicates are ignored: the sweep and the poller never send the same id twice', async () => {
    const { hub, prisma, collect } = setup();
    ev(prisma, 1, 'r1');
    const { got, sub } = collect();
    await wait(40);
    for (let i = 2; i <= 6; i++) ev(prisma, i, `r${i}`);
    await wait(250);                      // several polls and sweeps
    const ids = got.filter((m) => m.type === 'recipient').map((m) => m.id);
    expect(ids).toEqual(['2', '3', '4', '5', '6']);
    sub.unsubscribe(); hub.onModuleDestroy();
  });

  it('a reconnect with Last-Event-ID while another event commits late loses nothing that is above the cursor and repeats nothing', async () => {
    const { hub, prisma, collect } = setup();
    for (let i = 1; i <= 4; i++) ev(prisma, i, `r${i}`);
    const a = collect('2');
    await wait(60);
    ev(prisma, 7, 'r7');
    await wait(60);
    ev(prisma, 6, 'r6');                  // late
    await wait(150);
    const ids = a.got.filter((m) => m.type === 'recipient').map((m) => m.id);
    expect(ids.sort()).toEqual(['3', '4', '6', '7']);
    a.sub.unsubscribe(); hub.onModuleDestroy();
  });

  it('counters frames are recomputed from the durable recipient rows, also when no event arrives (idle reconcile)', async () => {
    const { hub, prisma, collect } = setup();
    ev(prisma, 1, 'r1');
    const { got, sub } = collect();
    await wait(40);
    // a state change WITHOUT an event on this stream (e.g. another admin paused the campaign / a lost frame)
    await prisma.newsletterRecipient.create({ data: { campaignId: 'c1', target: 'a@x.com', status: 'SENT' } });
    await prisma.newsletterRecipient.create({ data: { campaignId: 'c1', target: 'b@x.com', status: 'FAILED', outcomeUnknown: true } });
    await wait(250);
    const last = [...got].reverse().find((m) => m.type === 'counters');
    expect(last.data.counters).toMatchObject({ total: 2, accepted: 1, unknown: 1 });
    sub.unsubscribe(); hub.onModuleDestroy();
  });

  it('events from the unknown-outcome resolution flow through the same stream with the resolved display status', async () => {
    const { hub, prisma, collect } = setup();
    ev(prisma, 1, 'r1', { type: 'UNKNOWN_OUTCOME', toStatus: 'FAILED' });
    const { got, sub } = collect('0');
    await wait(40);
    ev(prisma, 2, 'r1', { type: 'RESOLVED_SENT', fromStatus: 'FAILED', toStatus: 'SENT', actorId: 'admin-7', reason: 'x' });
    await wait(80);
    const frames = got.filter((m) => m.type === 'recipient').map((m) => m.data);
    expect(frames.map((f: any) => [f.event, f.displayStatus])).toEqual([['UNKNOWN_OUTCOME', 'UNKNOWN'], ['RESOLVED_SENT', 'ACCEPTED']]);
    expect(JSON.stringify(frames)).not.toContain('admin-7');   // actor ids are for the audit history endpoint only
    sub.unsubscribe(); hub.onModuleDestroy();
  });
});
