// Logic test of the PostgreSQL job queue with a recording Prisma stub. The SQL itself (SKIP LOCKED claim, partial unique
// index) needs a real PostgreSQL and is NOT proven here (see scripts/jobs/verify-jobs-queue.mjs).
import { JobsService } from './jobs.service';

function make(claimRows: any[][] = [], bullUp = false) {
  const sqlLog: { text: string; values: unknown[] }[] = [];
  const flat = (sql: any) => ({
    text: (sql.strings as string[]).join('?'),
    values: sql.values as unknown[],
  });
  const prisma: any = {
    $queryRaw: jest.fn(async (sql: any) => {
      const f = flat(sql);
      sqlLog.push(f);
      if (f.text.includes('jobs:claim')) return claimRows.shift() ?? [];
      if (f.text.includes('INSERT INTO background_jobs'))
        return prisma.__insert(f);
      return [];
    }),
    $executeRaw: jest.fn(async (sql: any) => {
      sqlLog.push(flat(sql));
      return 1;
    }),
    __insert: (_f: any) => [{ id: 'job-1' }],
  };
  const redis: any = {
    enabled: bullUp,
    isAvailable: () => bullUp,
    guardQueue: async (op: () => Promise<unknown>) => op(),
  };
  const added: any[] = [];
  const queue: any = {
    add: jest.fn(async (name: string, data: any, opts: any) => {
      added.push({ name, data, opts });
      return { data };
    }),
    getJob: jest.fn(async () => null),
  };
  const svc = new JobsService(
    prisma,
    redis,
    bullUp ? queue : undefined,
    undefined,
  );
  return { svc, prisma, sqlLog, redis, queue, added };
}
const job = (over: Partial<any> = {}) => ({
  id: 'j1',
  queue: 'q',
  name: 'n',
  payload: { a: 1 },
  attempts: 1,
  claimToken: 'tok',
  maxAttempts: 3,
  backoffMs: 1000,
  ...over,
});

describe('JobsService (durable PostgreSQL queue, no Redis)', () => {
  it('PostgreSQL mode (Redis off): enqueue is one INSERT with ON CONFLICT on the active dedupe key; a duplicate returns null (no second job)', async () => {
    const { svc, prisma, sqlLog } = make();
    expect(
      await svc.enqueue('q', 'n', { x: 1 }, { dedupeKey: 'k1', delayMs: 5000 }),
    ).toBe('job-1');
    expect(sqlLog[0].text).toContain('ON CONFLICT ("dedupeKey") WHERE');
    prisma.__insert = () => [];
    expect(
      await svc.enqueue('q', 'n', { x: 1 }, { dedupeKey: 'k1', delayMs: 5000 }),
    ).toBeNull();
  });

  it('a handler that succeeds completes the job with its exact claim token', async () => {
    const { svc, sqlLog } = make([[job()]]);
    const handler = jest.fn(async () => undefined);
    svc.register('q', handler);
    await svc.tick();
    expect(handler).toHaveBeenCalledWith({
      id: 'j1',
      name: 'n',
      payload: { a: 1 },
      attempt: 1,
    });
    const done = sqlLog.find((s) => s.text.includes("status = 'DONE'"))!;
    expect(done.values).toEqual(expect.arrayContaining(['j1', 'tok']));
  });

  it('a failing handler re-queues with exponential backoff while attempts remain', async () => {
    const { svc, sqlLog } = make([[job({ attempts: 2 })]]);
    svc.register('q', async () => {
      throw new Error('smtp down');
    });
    const before = Date.now();
    await svc.tick();
    const upd = sqlLog.find(
      (s) => s.text.includes('"lastError"') && s.text.includes('WHERE id'),
    )!;
    expect(upd.values[0]).toBe('PENDING');
    expect(upd.values[1]).toBe('smtp down');
    const runAt = upd.values[2] as Date;
    expect(runAt.getTime() - before).toBeGreaterThanOrEqual(1900); // 1000 * 2^(2-1)
    expect(upd.values).toEqual(expect.arrayContaining(['j1', 'tok']));
  });

  it('an exhausted job becomes DEAD (kept for an operator), never silently dropped', async () => {
    const { svc, sqlLog } = make([[job({ attempts: 3 })]]);
    svc.register('q', async () => {
      throw new Error('still failing');
    });
    await svc.tick();
    const upd = sqlLog.find(
      (s) => s.text.includes('"lastError"') && s.text.includes('WHERE id'),
    )!;
    expect(upd.values[0]).toBe('DEAD');
    expect(
      sqlLog.some((s) => /DELETE FROM background_jobs WHERE id/.test(s.text)),
    ).toBe(false);
  });

  it('a queue without a registered handler is never claimed; with no handlers at all nothing is polled', async () => {
    const { svc, prisma } = make();
    await svc.tick();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    svc.register('q', async () => undefined);
    await svc.tick();
    const claim = (prisma.$queryRaw.mock.calls as any[])
      .map((c) => c[0])
      .find((s) => s.strings.join('?').includes('jobs:claim'));
    expect(claim.values.find((v: unknown) => Array.isArray(v))).toEqual(['q']); // only queues this instance handles
  });

  it('claim uses FOR UPDATE SKIP LOCKED and a fresh token; stale RUNNING jobs are recovered each tick', async () => {
    const { svc, sqlLog } = make();
    svc.register('q', async () => undefined);
    await svc.tick();
    const claim = sqlLog.find((s) => s.text.includes('jobs:claim'))!;
    expect(claim.text).toContain('FOR UPDATE SKIP LOCKED');
    expect(claim.text).toContain('gen_random_uuid()');
    expect(
      sqlLog.some(
        (s) => s.text.includes('jobs:stale') && s.text.includes("'DEAD'"),
      ),
    ).toBe(true);
  });

  it('cancelPending only deletes jobs that have not started', async () => {
    const { svc, sqlLog } = make();
    await svc.cancelPending('k');
    expect(sqlLog[0].text).toContain("status = 'PENDING'");
  });
});

describe('JobsService provider strategy (BullMQ when Redis is healthy, PostgreSQL otherwise)', () => {
  it('Redis healthy: enqueue goes to BullMQ (jobId without ":", delay, attempts, shared __jid) and NOT to PostgreSQL', async () => {
    const { svc, added, sqlLog } = make([], true);
    // QUEUE_NAMES.ORDER_EMAIL = 'order-email'; the constructor maps the injected queue to it
    const id = await svc.enqueue(
      'order-email',
      'order-email',
      { orderId: 'o1' },
      { dedupeKey: 'order-email:o1:placed', maxAttempts: 3, backoffMs: 5000 },
    );
    expect(id).toBeTruthy();
    expect(added).toHaveLength(1);
    expect(added[0].opts).toMatchObject({
      jobId: 'order-email__o1__placed',
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
    });
    expect(added[0].data).toEqual({ orderId: 'o1', __jid: id });
    expect(
      sqlLog.some((s) => s.text.includes('INSERT INTO background_jobs')),
    ).toBe(false);
    expect(svc.mode()).toBe('bullmq');
  });

  it('Redis down / not configured: enqueue is a PostgreSQL INSERT and BullMQ is not touched', async () => {
    const down = make([], false);
    await down.svc.enqueue('order-email', 'order-email', {}, {});
    expect(
      down.sqlLog.some((s) => s.text.includes('INSERT INTO background_jobs')),
    ).toBe(true);
    expect(down.svc.mode()).toBe('postgres');
    const unhealthy = make([], true);
    (unhealthy.redis as any).isAvailable = () => false;
    await unhealthy.svc.enqueue('order-email', 'order-email', {}, {});
    expect(unhealthy.queue.add).not.toHaveBeenCalled();
    expect(
      unhealthy.sqlLog.some((s) =>
        s.text.includes('INSERT INTO background_jobs'),
      ),
    ).toBe(true);
  });

  it('a failing/slow BullMQ add falls back to PostgreSQL with the SAME job instance id (so a copy that did land cannot run twice)', async () => {
    const { svc, queue, sqlLog, prisma } = make([], true);
    prisma.__insert = (f: any) => [{ id: f.values[0] }];
    queue.add.mockImplementationOnce(async (_n: string, data: any) => {
      queue.lastJid = data.__jid;
      throw new Error('timeout');
    });
    const id = await svc.enqueue(
      'order-email',
      'order-email',
      { orderId: 'o1' },
      {},
    );
    const ins = sqlLog.find((s) =>
      s.text.includes('INSERT INTO background_jobs'),
    )!;
    expect(id).toBe(ins.values[0]);
    expect(ins.values[0]).toBe(queue.lastJid);
  });

  it('a BullMQ dedupe hit (jobId already queued) returns null: no second job', async () => {
    const { svc, queue } = make([], true);
    queue.add.mockImplementationOnce(async () => ({
      data: { __jid: 'some-other-id' },
    }));
    expect(
      await svc.enqueue('order-email', 'order-email', {}, { dedupeKey: 'k' }),
    ).toBeNull();
  });

  it('Redis healthy again: pending PostgreSQL jobs are RELAYED into BullMQ (remaining delay, same id), marked DONE, and never executed by the PG worker', async () => {
    const runAt = new Date(Date.now() + 60_000);
    const row = {
      id: 'pg-1',
      queue: 'order-email',
      name: 'order-email',
      payload: { orderId: 'o9' },
      attempts: 0,
      claimToken: 'tok',
      maxAttempts: 3,
      backoffMs: 5000,
      dedupeKey: 'order-email:o9:x',
      runAt,
    };
    const { svc, added, sqlLog } = make([[row]], true);
    const handler = jest.fn(async () => undefined);
    svc.register('order-email', handler);
    await svc.tick();
    expect(handler).not.toHaveBeenCalled();
    expect(added[0].data).toEqual({ orderId: 'o9', __jid: 'pg-1' });
    expect(added[0].opts.jobId).toBe('order-email__o9__x');
    expect(added[0].opts.delay).toBeGreaterThan(50_000);
    expect(added[0].opts.attempts).toBe(3);
    const claim = sqlLog.find((s) => s.text.includes('jobs:claim'))!;
    expect(claim.values).toEqual(
      expect.arrayContaining([true, ['order-email']]),
    ); // relay mode: ignores runAt
    const done = sqlLog.find((s) => s.text.includes("'relayed to BullMQ'"))!;
    expect(done.values).toEqual(expect.arrayContaining(['pg-1', 'tok']));
  });

  it('a relay that fails (Redis flapped) hands the row back to PENDING without charging an attempt and stops', async () => {
    const row = {
      id: 'pg-1',
      queue: 'order-email',
      name: 'n',
      payload: {},
      attempts: 1,
      claimToken: 'tok',
      maxAttempts: 3,
      backoffMs: 1000,
      dedupeKey: null,
      runAt: new Date(),
    };
    const { svc, queue, sqlLog } = make([[row, { ...row, id: 'pg-2' }]], true);
    queue.add.mockRejectedValueOnce(new Error('redis down again'));
    svc.register('order-email', async () => undefined);
    await svc.tick();
    expect(queue.add).toHaveBeenCalledTimes(1); // stopped after the first failure
    const back = sqlLog.find(
      (s) =>
        s.text.includes("status = 'PENDING'") &&
        s.text.includes('GREATEST(attempts - 1'),
    )!;
    expect(back.values).toEqual(expect.arrayContaining(['pg-1', 'tok']));
  });

  it('Redis down: the PostgreSQL worker executes the job (and BullMQ is not used)', async () => {
    const row = {
      id: 'pg-1',
      queue: 'order-email',
      name: 'n',
      payload: { a: 1 },
      attempts: 1,
      claimToken: 'tok',
      maxAttempts: 3,
      backoffMs: 1000,
      dedupeKey: null,
      runAt: new Date(),
    };
    const { svc, queue } = make([[row]], false);
    const handler = jest.fn(async () => undefined);
    svc.register('order-email', handler);
    await svc.tick();
    expect(handler).toHaveBeenCalledWith({
      id: 'pg-1',
      name: 'n',
      payload: { a: 1 },
      attempt: 1,
    });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('execute(): skips an instance that already completed on the other backend; otherwise runs it, strips __jid and records completion', async () => {
    const { svc, prisma, sqlLog } = make();
    const handler = jest.fn(async () => undefined);
    svc.register('q', handler);
    prisma.$queryRaw.mockImplementationOnce(async () => [{ key: 'jid-1' }]); // ledger hit
    await svc.execute('q', {
      id: 'bull-9',
      name: 'n',
      payload: { a: 1, __jid: 'jid-1' },
      attempt: 1,
    });
    expect(handler).not.toHaveBeenCalled();
    await svc.execute('q', {
      id: 'bull-9',
      name: 'n',
      payload: { a: 1, __jid: 'jid-2' },
      attempt: 1,
    });
    expect(handler).toHaveBeenCalledWith({
      id: 'jid-2',
      name: 'n',
      payload: { a: 1 },
      attempt: 1,
    });
    expect(
      sqlLog.some(
        (s) =>
          s.text.includes('INSERT INTO job_completions') &&
          s.values[0] === 'jid-2',
      ),
    ).toBe(true);
  });

  it('a handler error is NOT recorded as completed (the job is retried by whichever backend owns it)', async () => {
    const { svc, sqlLog } = make();
    svc.register('q', async () => {
      throw new Error('smtp');
    });
    await expect(
      svc.execute('q', {
        id: 'x',
        name: 'n',
        payload: { __jid: 'jid-3' },
        attempt: 1,
      }),
    ).rejects.toThrow('smtp');
    expect(
      sqlLog.some((s) => s.text.includes('INSERT INTO job_completions')),
    ).toBe(false);
  });

  it('cancelAll removes a delayed BullMQ job and the PostgreSQL row', async () => {
    const { svc, queue, sqlLog } = make([], true);
    const remove = jest.fn(async () => undefined);
    queue.getJob.mockResolvedValueOnce({
      getState: async () => 'delayed',
      remove,
    });
    await svc.cancelAll('order-email', 'campaign-reminder:c1');
    expect(queue.getJob).toHaveBeenCalledWith('campaign-reminder__c1');
    expect(remove).toHaveBeenCalled();
    expect(
      sqlLog.some((s) => s.text.includes('DELETE FROM background_jobs')),
    ).toBe(true);
  });
});

describe('JobsService — transactional outbox, BullMQ failure cooldown, relay (checkout e-mail path)', () => {
  it("OUTBOX: enqueue with { tx } writes through the CALLER'S transaction client even while Redis is healthy (never straight to BullMQ)", async () => {
    const { svc, prisma, queue } = make([], true);
    const txRows: string[] = [];
    const tx: any = {
      $queryRaw: jest.fn(async (sql: any) => {
        txRows.push((sql.strings as string[]).join('?'));
        return [{ id: 'row-1' }];
      }),
    };
    const id = await svc.enqueue(
      'order-email',
      'order-email',
      { orderId: 'o1', event: 'order-placed' },
      {
        tx,
        dedupeKey: 'order-email:o1:order-placed',
        maxAttempts: 6,
        backoffMs: 30000,
      },
    );
    expect(id).toBe('row-1');
    expect(txRows[0]).toContain('INSERT INTO background_jobs');
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw).not.toHaveBeenCalled(); // not the pool: same transaction as the order
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('REDIS RECOVERED: a pending outbox row is relayed into BullMQ with its retry policy and marked DONE-relayed', async () => {
    const row = {
      id: 'row-1',
      queue: 'order-email',
      name: 'order-email',
      payload: { orderId: 'o1', event: 'order-placed' },
      attempts: 0,
      claimToken: 'tok',
      maxAttempts: 6,
      backoffMs: 30000,
      dedupeKey: 'order-email:o1:order-placed',
      runAt: new Date(),
    };
    const { svc, added, sqlLog } = make([[row]], true);
    svc.register('order-email', async () => undefined);
    await svc.tick();
    expect(added).toHaveLength(1);
    expect(added[0].data).toMatchObject({
      orderId: 'o1',
      event: 'order-placed',
      __jid: 'row-1',
    });
    expect(added[0].opts).toMatchObject({
      attempts: 6,
      backoff: { type: 'exponential', delay: 30000 },
    });
    expect(
      sqlLog.some(
        (s) =>
          s.text.includes("status = 'DONE'") &&
          s.text.includes('relayed to BullMQ'),
      ),
    ).toBe(true);
  });

  it('BULLMQ BROKEN while the cache client looks healthy: the add failure hands the job to the PostgreSQL worker (no job stuck PENDING)', async () => {
    const { svc, queue } = make([], true);
    queue.add.mockRejectedValueOnce(new Error('bullmq connection refused'));
    expect(svc.bullActive()).toBe(true);
    await svc.enqueue('order-email', 'n', { a: 1 }); // falls back to PostgreSQL
    expect(svc.bullActive()).toBe(false); // PostgreSQL worker now owns jobs
  });

  it('after the cooldown BullMQ is probed again and a successful add restores BullMQ mode', async () => {
    const { svc, queue } = make([], true);
    queue.add.mockRejectedValueOnce(new Error('down'));
    const realNow = Date.now;
    try {
      await svc.enqueue('order-email', 'n', { a: 1 });
      expect(svc.bullActive()).toBe(false);
      Date.now = () => realNow() + 31_000;
      expect(svc.bullActive()).toBe(true);
      await svc.enqueue('order-email', 'n', { a: 2 });
      expect(svc.bullActive()).toBe(true);
    } finally {
      Date.now = realNow;
    }
  });

  it('nudge() is a safe no-op under test and never throws', () => {
    const { svc } = make();
    expect(() => svc.nudge()).not.toThrow();
  });
});

describe('JobsService — exhausted (failed) BullMQ jobs must not block re-enqueue of the same order e-mail', () => {
  const stateJob = (state: string, jid = 'old-jid') => ({
    data: { __jid: jid },
    getState: jest.fn(async () => state),
    remove: jest.fn(async () => undefined),
  });

  it('a FAILED job with the same jobId is removed and a fresh job is added (returns the new instance id)', async () => {
    const { svc, queue, added } = make([], true);
    const failed = stateJob('failed');
    queue.getJob.mockImplementationOnce(async () => failed);
    const id = await svc.enqueue(
      'order-email',
      'order-email',
      { orderId: 'o1' },
      { dedupeKey: 'order-email:o1:order-placed' },
    );
    expect(queue.getJob).toHaveBeenCalledWith('order-email__o1__order-placed');
    expect(failed.remove).toHaveBeenCalledTimes(1);
    expect(added).toHaveLength(1);
    expect(id).toBeTruthy();
    expect(added[0].data.__jid).toBe(id);
  });

  it.each(['waiting', 'delayed', 'active', 'completed'])(
    'a %s job with the same jobId is NOT touched (still a dedupe hit, no duplicate e-mail)',
    async (state) => {
      const { svc, queue } = make([], true);
      const existing = stateJob(state);
      queue.getJob.mockImplementationOnce(async () => existing);
      queue.add.mockImplementationOnce(async () => ({
        data: { __jid: 'old-jid' },
      }));
      expect(
        await svc.enqueue('order-email', 'order-email', {}, { dedupeKey: 'k' }),
      ).toBeNull();
      expect(existing.remove).not.toHaveBeenCalled();
    },
  );

  it('a failing remove() (another instance removed it first) does not break the enqueue', async () => {
    const { svc, queue, added } = make([], true);
    const failed = stateJob('failed');
    failed.remove.mockImplementationOnce(async () => {
      throw new Error('Missing key');
    });
    queue.getJob.mockImplementationOnce(async () => failed);
    expect(
      await svc.enqueue('order-email', 'order-email', {}, { dedupeKey: 'k' }),
    ).toBeTruthy();
    expect(added).toHaveLength(1);
  });
});

describe('JobsService.stats — exhausted BullMQ jobs', () => {
  it('reports bullFailed only while BullMQ is active, and never throws if the count fails', async () => {
    const { svc, queue } = make([], true);
    queue.getFailedCount = jest.fn(async () => 3);
    expect(await svc.stats()).toMatchObject({ bullFailed: 3, mode: 'bullmq' });
    queue.getFailedCount = jest.fn(async () => {
      throw new Error('redis down');
    });
    expect(await svc.stats()).not.toHaveProperty('bullFailed');
    const off = make([], false);
    expect(await off.svc.stats()).not.toHaveProperty('bullFailed');
  });
});

describe('JobsService.stats — every producing queue (ORDER_EMAIL + CAMPAIGN_REMINDER)', () => {
  function twoQueues(orderFailed: number | Error, reminderFailed: number | Error | 'hang') {
    const { prisma, redis } = make([], true);
    const q = (v: number | Error | 'hang') => ({
      add: jest.fn(),
      getJob: jest.fn(),
      getFailedCount: jest.fn(() =>
        v === 'hang'
          ? new Promise<number>(() => undefined)
          : v instanceof Error
            ? Promise.reject(v)
            : Promise.resolve(v),
      ),
    });
    // Same guard semantics as RedisService.guardQueue: race the operation against a timeout.
    redis.guardQueue = (op: () => Promise<unknown>, ms = 1500) =>
      Promise.race([
        op(),
        new Promise((_r, rej) => setTimeout(() => rej(new Error('queue operation timed out')), ms)),
      ]);
    return new JobsService(prisma, redis, q(orderFailed) as any, q(reminderFailed) as any);
  }

  it('sums failed jobs from BOTH queues and breaks them down per queue', async () => {
    const stats = await twoQueues(2, 5).stats();
    expect(stats).toMatchObject({
      bullFailed: 7,
      bullFailedByQueue: { 'order-email': 2, 'campaign-reminder': 5 },
    });
    expect(stats).not.toHaveProperty('bullUnreadable');
  });

  it('a CAMPAIGN_REMINDER-only failure is no longer invisible', async () => {
    const stats = await twoQueues(0, 4).stats();
    expect(stats.bullFailed).toBe(4);
  });

  it('one unreadable queue is flagged (not silently treated as 0) while the other is still counted', async () => {
    const stats = await twoQueues(3, new Error('boom')).stats();
    expect(stats).toMatchObject({
      bullFailed: 3,
      bullFailedByQueue: { 'order-email': 3 },
      bullUnreadable: ['campaign-reminder'],
    });
  });

  it('a hanging queue cannot make stats() hang (bounded by the per-queue guard)', async () => {
    const started = Date.now();
    const stats = await twoQueues(1, 'hang').stats();
    expect(Date.now() - started).toBeLessThan(6000);
    expect(stats).toMatchObject({ bullFailed: 1, bullUnreadable: ['campaign-reminder'] });
  }, 10000);

  it('with Redis off the PostgreSQL stats still work and no BullMQ keys are reported', async () => {
    const off = make([], false);
    const stats = await off.svc.stats();
    expect(stats).not.toHaveProperty('bullFailed');
    expect(stats).not.toHaveProperty('bullUnreadable');
    expect(stats.mode).toBe('postgres');
  });
});
