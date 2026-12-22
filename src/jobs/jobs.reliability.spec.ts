import { randomUUID } from 'crypto';
import { JobsService } from './jobs.service';
import { PermanentJobError, sanitizeJobError, jobBackoffMs } from './job-errors';
import { runBullJob } from '../queue/bull-workers';
import { OrderEmailProcessor } from '../modules/orders/order-email.processor';
import { CampaignReminderProcessor } from '../modules/campaign-reminder/campaign-reminder.processor';

// V1.1.0 Task 05 - queue reliability. The REAL JobsService runs against an in-memory MODEL of background_jobs / job_completions
// (SKIP LOCKED, partial unique index and clocks are simulated, NOT proven: that needs a real PostgreSQL, see the report).
type Row = { id: string; queue: string; name: string; payload: any; status: string; dedupeKey: string | null; attempts: number; maxAttempts: number; backoffMs: number; runAt: Date; lockedAt: Date | null; claimToken: string | null; lastError: string | null };

function world(opts: { bullUp?: boolean } = {}) {
  const rows: Row[] = [];
  const ledger = new Set<string>();
  const text = (sql: any) => (sql.strings as string[]).join('?');
  const prisma: any = {
    $queryRaw: jest.fn(async (sql: any) => { await Promise.resolve();
      const t = text(sql); const v = sql.values as any[];
      if (t.includes('INSERT INTO background_jobs')) {
        const [id, queue, name, payload, dedupeKey, maxAttempts, backoffMs, runAt] = v;
        if (dedupeKey && rows.some((r) => r.dedupeKey === dedupeKey && ['PENDING', 'RUNNING'].includes(r.status))) return [];
        rows.push({ id, queue, name, payload: JSON.parse(payload), status: 'PENDING', dedupeKey, attempts: 0, maxAttempts, backoffMs, runAt, lockedAt: null, claimToken: null, lastError: null });
        return [{ id }];
      }
      if (t.includes('jobs:claim')) {
        const [inc, forRelay, queues, limit] = v;
        const due = rows.filter((r) => r.status === 'PENDING' && (forRelay || r.runAt.getTime() <= Date.now()) && queues.includes(r.queue)).sort((a, b) => a.runAt.getTime() - b.runAt.getTime()).slice(0, limit);
        due.forEach((r) => { r.status = 'RUNNING'; r.attempts += inc; r.lockedAt = new Date(); r.claimToken = randomUUID(); });
        return due.map((r) => ({ ...r }));
      }
      if (t.includes('FROM job_completions')) return ledger.has(v[0]) ? [{ key: v[0] }] : [];
      if (t.includes('FROM background_jobs WHERE status IN')) return [];
      return [];
    }),
    $executeRaw: jest.fn(async (sql: any) => { await Promise.resolve();
      const t = text(sql); const v = sql.values as any[];
      if (t.includes('INSERT INTO job_completions')) { ledger.add(v[0]); return 1; }
      const byToken = (id: string, tok: string) => rows.find((r) => r.id === id && r.claimToken === tok && r.status === 'RUNNING');
      if (t.includes("SET status = 'DONE'")) { const r = byToken(v[0], v[1]); if (r) { r.status = 'DONE'; r.claimToken = null; r.lockedAt = null; r.lastError = null; } return r ? 1 : 0; }
      if (t.includes('GREATEST(attempts - 1, 0)')) { const r = byToken(v[0], v[1]); if (r) { r.status = 'PENDING'; r.attempts = Math.max(0, r.attempts - 1); r.claimToken = null; r.lockedAt = null; } return r ? 1 : 0; }
      if (t.includes('SET status = ?, "lastError"')) { const [status, err, runAt, id, tok] = v; const r = byToken(id, tok); if (r) { r.status = status; r.lastError = err; r.runAt = runAt; r.claimToken = null; r.lockedAt = null; } return r ? 1 : 0; }
      if (t.includes('jobs:stale')) { const stale = rows.filter((r) => r.status === 'RUNNING' && r.lockedAt && r.lockedAt.getTime() < Date.now() - v[0]); stale.forEach((r) => { r.status = r.attempts >= r.maxAttempts ? 'DEAD' : 'PENDING'; r.claimToken = null; r.lockedAt = null; r.lastError = 'worker stopped while running this job'; r.runAt = new Date(); }); return stale.length; }
      return 0;
    }),
  };
  const redis: any = { enabled: !!opts.bullUp, isAvailable: () => !!opts.bullUp, guardQueue: async (op: () => Promise<unknown>) => op() };
  const added: any[] = [];
  const queue: any = { add: jest.fn(async (name: string, data: any, o: any) => { await Promise.resolve(); added.push({ name, data, opts: o }); return { data }; }), getJob: jest.fn(() => Promise.resolve(null)), on: () => undefined };
  const svc = new JobsService(prisma, redis, opts.bullUp ? queue : undefined, undefined);
  const settle = () => new Promise((r) => setImmediate(r));
  const due = (r: Row) => { r.runAt = new Date(0); };
  return { svc, rows, ledger, prisma, added, queue, settle, due };
}
const Q = 'order-email';
const job = (over: any = {}) => ({ payload: { orderId: 'o1', event: 'order-placed' }, opts: { dedupeKey: 'order-email:o1:order-placed', maxAttempts: 3, backoffMs: 1000, ...over }, });

describe('PostgreSQL queue lifecycle (model)', () => {
  it('SUCCESS: handler runs once, row DONE, completion recorded in the ledger', async () => {
    const w = world(); const calls: any[] = [];
    await w.svc.enqueue(Q, 'order-email', job().payload, job().opts);
    w.svc.register(Q, async (j) => { await Promise.resolve(); calls.push(j); });
    await w.svc.tick(); await w.settle();
    expect(calls).toHaveLength(1);
    expect(calls[0].payload).toEqual({ orderId: 'o1', event: 'order-placed' });
    expect(w.rows[0].status).toBe('DONE');
    expect(w.ledger.size).toBe(1);
  });
  it('TRANSIENT failure: PENDING with attempt count + error + backoff, then succeeds on retry (ledger written only after success)', async () => {
    const w = world(); let n = 0;
    await w.svc.enqueue(Q, 'order-email', job().payload, job().opts);
    w.svc.register(Q, async () => { await Promise.resolve(); n++; if (n === 1) throw new Error('smtp down'); });
    await w.svc.tick();
    expect(w.rows[0].status).toBe('PENDING'); expect(w.rows[0].attempts).toBe(1); expect(w.rows[0].lastError).toBe('smtp down');
    expect(w.rows[0].runAt.getTime()).toBeGreaterThan(Date.now() + 500); // backoff applied
    expect(w.ledger.size).toBe(0);
    await w.svc.tick(); expect(n).toBe(1); // not due yet
    w.due(w.rows[0]); await w.svc.tick(); await w.settle();
    expect(n).toBe(2); expect(w.rows[0].status).toBe('DONE'); expect(w.ledger.size).toBe(1);
  });
  it('PERMANENT failure: DEAD after ONE attempt (no retry), reason kept and marked permanent', async () => {
    const w = world(); let n = 0;
    await w.svc.enqueue(Q, 'order-email', job().payload, job().opts);
    w.svc.register(Q, async () => { await Promise.resolve(); n++; throw new PermanentJobError('invalid payload'); });
    await w.svc.tick(); w.due(w.rows[0]); await w.svc.tick(); await w.settle();
    expect(n).toBe(1); expect(w.rows[0].status).toBe('DEAD'); expect(w.rows[0].attempts).toBe(1);
    expect(w.rows[0].lastError).toBe('permanent failure: invalid payload');
    expect(w.ledger.size).toBe(0);
  });
  it('MAX RETRIES exhausted: DEAD after maxAttempts and never claimed again', async () => {
    const w = world(); let n = 0;
    await w.svc.enqueue(Q, 'order-email', job().payload, job({ maxAttempts: 2 }).opts);
    w.svc.register(Q, async () => { await Promise.resolve(); n++; throw new Error('still down'); });
    for (let i = 0; i < 4; i++) { w.rows.forEach(w.due); await w.svc.tick(); }
    expect(n).toBe(2); expect(w.rows[0].status).toBe('DEAD'); expect(w.rows[0].lastError).toBe('still down');
  });
  it('DUPLICATE submission: the second enqueue of an active (order, event) creates no second job; after completion a new one is allowed', async () => {
    const w = world();
    const a = await w.svc.enqueue(Q, 'order-email', job().payload, job().opts);
    const b = await w.svc.enqueue(Q, 'order-email', job().payload, job().opts);
    expect(a).toBeTruthy(); expect(b).toBeNull(); expect(w.rows).toHaveLength(1);
    w.svc.register(Q, () => Promise.resolve(undefined)); await w.svc.tick(); await w.settle();
    expect(await w.svc.enqueue(Q, 'order-email', job().payload, job().opts)).toBeTruthy();
    expect(w.rows).toHaveLength(2);
  });
  it('DUPLICATE delivery of the same job instance (other backend / relay copy): the handler effect happens once', async () => {
    const w = world(); let n = 0;
    w.svc.register(Q, async () => { await Promise.resolve(); n++; });
    const copy = { id: 'bull-1', name: 'order-email', payload: { orderId: 'o1', event: 'order-placed', __jid: 'jid-1' }, attempt: 1 };
    await w.svc.execute(Q, copy); await w.svc.execute(Q, { ...copy, id: 'pg-9' });
    expect(n).toBe(1);
  });
  it('STALE recovery: a RUNNING job whose worker vanished is re-queued and completed by a NEW service instance; an exhausted one goes DEAD', async () => {
    const w = world(); let n = 0;
    await w.svc.enqueue(Q, 'order-email', job().payload, job().opts);
    await w.svc.enqueue(Q, 'order-email', { orderId: 'o2', event: 'order-placed' }, { ...job().opts, dedupeKey: 'order-email:o2:order-placed', maxAttempts: 1 });
    w.rows.forEach((r) => { r.status = 'RUNNING'; r.attempts = 1; r.claimToken = 'dead-worker'; r.lockedAt = new Date(Date.now() - 11 * 60_000); });
    const restarted = new JobsService(w.prisma, { enabled: false, isAvailable: () => false, guardQueue: (f: any) => Promise.resolve(f()) } as any, undefined, undefined);
    restarted.register(Q, async () => { await Promise.resolve(); n++; });
    await restarted.tick(); await w.settle();
    const [r1, r2] = w.rows;
    expect(r1.status).toBe('DONE'); expect(n).toBe(1);
    expect(r2.status).toBe('DEAD'); expect(r2.lastError).toBe('worker stopped while running this job');
  });
  it('FAILURE ISOLATION: one failing job never stops the others or makes tick() throw', async () => {
    const w = world(); const done: string[] = [];
    await w.svc.enqueue(Q, 'order-email', { orderId: 'bad', event: 'order-placed' }, { ...job().opts, dedupeKey: 'k-bad' });
    await w.svc.enqueue(Q, 'order-email', { orderId: 'good', event: 'order-placed' }, { ...job().opts, dedupeKey: 'k-good' });
    w.svc.register(Q, async (j) => { await Promise.resolve(); if (j.payload.orderId === 'bad') throw new PermanentJobError('x'); done.push(j.payload.orderId); });
    let threw = false; try { await w.svc.tick(); } catch { threw = true; }
    expect(threw).toBe(false); expect(done).toEqual(['good']);
    expect(w.rows.find((r) => r.dedupeKey === 'k-bad')!.status).toBe('DEAD');
    expect(w.rows.find((r) => r.dedupeKey === 'k-good')!.status).toBe('DONE');
  });
  it('the stored / logged error text never contains credentials', async () => {
    const w = world();
    await w.svc.enqueue(Q, 'order-email', job().payload, job().opts);
    w.svc.register(Q, async () => { await Promise.resolve(); throw new Error('connect failed smtp://mailer:S3cr3t@smtp.example.com:587 password=hunter2'); });
    await w.svc.tick();
    expect(w.rows[0].lastError!.includes('S3cr3t')).toBe(false);
    expect(w.rows[0].lastError!.includes('hunter2')).toBe(false);
    expect(w.rows[0].lastError).toContain('smtp.example.com');
  });
});

describe('graceful shutdown (model)', () => {
  it('onModuleDestroy waits for the running job, which is then recorded as DONE; no new claims afterwards', async () => {
    const w = world(); let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    await w.svc.enqueue(Q, 'order-email', job().payload, job().opts);
    w.svc.register(Q, async () => { await gate; });
    const tick = w.svc.tick(); await w.settle();
    let destroyed = false; const d = w.svc.onModuleDestroy().then(() => { destroyed = true; });
    await w.settle(); expect(destroyed).toBe(false); // still waiting for the in-flight job
    release(); await d; await tick;
    expect(destroyed).toBe(true); expect(w.rows[0].status).toBe('DONE'); expect(w.ledger.size).toBe(1);
    await w.svc.enqueue(Q, 'order-email', { orderId: 'o9', event: 'order-placed' }, { ...job().opts, dedupeKey: 'k9' });
    await w.svc.tick(); expect(w.rows[1].status).toBe('PENDING'); // closing: no new claim
  });
  it('claimed-but-not-started jobs are handed back to PENDING with the attempt NOT charged', async () => {
    const w = world(); const ran: string[] = [];
    for (const id of ['a', 'b', 'c']) await w.svc.enqueue(Q, 'order-email', { orderId: id, event: 'order-placed' }, { ...job().opts, dedupeKey: `k-${id}` });
    w.svc.register(Q, async (j) => { await Promise.resolve(); ran.push(j.payload.orderId); void w.svc.onModuleDestroy(); });
    await w.svc.tick(); await w.settle();
    expect(ran).toEqual(['a']);
    const st = (k: string) => w.rows.find((r) => r.dedupeKey === k)!;
    expect(st('k-a').status).toBe('DONE');
    expect(st('k-b').status).toBe('PENDING'); expect(st('k-b').attempts).toBe(0);
    expect(st('k-c').status).toBe('PENDING'); expect(st('k-c').attempts).toBe(0);
  });
});

describe('BullMQ path', () => {
  it('PARITY: a job enqueued without retry options gets the PostgreSQL defaults (3 attempts, exponential 5 s) instead of a single attempt', async () => {
    const w = world({ bullUp: true });
    await w.svc.enqueue('order-email', 'remind', { a: 1 }, { dedupeKey: 'x:1' });
    expect(w.added[0].opts).toMatchObject({ attempts: 3, backoff: { type: 'exponential', delay: 5000 } });
  });
  it('explicit producer retry policy is unchanged (order e-mail: 6 attempts, 30 s)', async () => {
    const w = world({ bullUp: true });
    await w.svc.enqueue('order-email', 'order-email', { orderId: 'o1', event: 'order-placed' }, { dedupeKey: 'order-email:o1:order-placed', maxAttempts: 6, backoffMs: 30_000 });
    expect(w.added[0].opts).toMatchObject({ jobId: 'order-email__o1__order-placed', attempts: 6, backoff: { type: 'exponential', delay: 30000 } });
  });
  it('runBullJob: success runs the shared executor with attempt = attemptsMade + 1', async () => {
    const w = world(); const seen: any[] = []; w.svc.register(Q, async (j) => { await Promise.resolve(); seen.push(j); });
    await runBullJob(w.svc, Q, { id: 'bull-5', name: 'order-email', data: { orderId: 'o1', event: 'order-placed', __jid: 'J1' }, attemptsMade: 2 } as any);
    expect(seen[0].attempt).toBe(3); expect(seen[0].id).toBe('J1');
  });
  it('runBullJob: a PermanentJobError becomes UnrecoverableError (BullMQ stops retrying); a transient error is re-thrown unchanged', async () => {
    const w = world();
    w.svc.register(Q, async (j) => { await Promise.resolve(); if (j.payload.kind === 'perm') throw new PermanentJobError('bad'); throw new Error('smtp down'); });
    let e1: any = null; try { await runBullJob(w.svc, Q, { id: '1', name: 'n', data: { kind: 'perm', __jid: 'A' }, attemptsMade: 0 } as any); } catch (e) { e1 = e; }
    expect(e1.name).toBe('UnrecoverableError');
    let e2: any = null; try { await runBullJob(w.svc, Q, { id: '2', name: 'n', data: { kind: 'x', __jid: 'B' }, attemptsMade: 0 } as any); } catch (e) { e2 = e; }
    expect(e2.name).toBe('Error'); expect(e2.message).toBe('smtp down');
  });
  it('duplicate delivery across backends: a copy that already completed on the other backend is skipped', async () => {
    const w = world(); let n = 0; w.svc.register(Q, async () => { await Promise.resolve(); n++; });
    const data = { orderId: 'o1', event: 'order-placed', __jid: 'SAME' };
    await runBullJob(w.svc, Q, { id: 'b', name: 'order-email', data, attemptsMade: 0 } as any);
    await w.svc.execute(Q, { id: 'pg', name: 'order-email', payload: data, attempt: 1 });
    expect(n).toBe(1);
  });
});

describe('consumer payload validation (permanent, not retried)', () => {
  it('order-email: missing orderId / event => PermanentJobError and the database is never queried', async () => {
    const prisma: any = { order: { findUnique: jest.fn(() => Promise.resolve(null)) } };
    const p = new OrderEmailProcessor(prisma, { send: jest.fn() } as any, { register: () => undefined } as any);
    for (const payload of [null, {}, { orderId: '', event: 'order-placed' }, { orderId: 'o1' }, { orderId: 42, event: 'order-placed' }]) {
      let err: any = null; try { await p.process({ name: 'order-email', payload }); } catch (e) { err = e; }
      expect(err instanceof PermanentJobError).toBe(true);
    }
    expect(prisma.order.findUnique).toHaveBeenCalledTimes(0);
  });
  it('order-email: a valid payload still behaves as before (order missing => skipped, not an error)', async () => {
    const prisma: any = { order: { findUnique: jest.fn(() => Promise.resolve(null)) } };
    const p = new OrderEmailProcessor(prisma, { send: jest.fn() } as any, { register: () => undefined } as any);
    expect(await p.process({ name: 'order-email', payload: { orderId: 'o1', event: 'order-placed' } })).toBe('skipped-order-missing');
  });
  it('campaign-reminder: malformed payload => PermanentJobError, no notification created; valid payload creates exactly one', async () => {
    const create = jest.fn(() => Promise.resolve(({})));
    const p = new CampaignReminderProcessor({ create } as any, { register: () => undefined } as any);
    let err: any = null; try { await p.process({ entityType: 'bogus', entityId: 'x', name: 'n' } as any); } catch (e) { err = e; }
    expect(err instanceof PermanentJobError).toBe(true);
    expect(create).toHaveBeenCalledTimes(0);
    await p.process({ entityType: 'campaign', entityId: 'c1', name: 'Sale' });
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('helpers', () => {
  it('backoff keeps the original formula and is bounded; sanitizer leaves plain messages unchanged', () => {
    expect(jobBackoffMs(1, 30_000)).toBe(30_000); expect(jobBackoffMs(3, 5000)).toBe(20_000); expect(jobBackoffMs(60, 30_000)).toBe(3_600_000);
    expect(sanitizeJobError('smtp down')).toBe('smtp down');
    expect(sanitizeJobError(new Error('redis://default:pw@h:6379 failed'))).toBe('redis://*** failed');
  });
});
