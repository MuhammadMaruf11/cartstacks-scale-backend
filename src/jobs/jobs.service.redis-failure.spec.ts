// Queue enqueue failure and retry behaviour with a recording Prisma stub and a fake BullMQ queue (no Redis, no database).
import { EventEmitter } from 'events';
import { JobsService } from './jobs.service';

function make(opts: { bullUp?: boolean; insertFails?: boolean } = {}) {
  const sqlLog: { text: string; values: unknown[] }[] = [];
  const flat = (sql: any) => ({ text: (sql.strings as string[]).join('?'), values: sql.values as unknown[] });
  const prisma: any = {
    $queryRaw: jest.fn(async (sql: any) => {
      const f = flat(sql);
      sqlLog.push(f);
      if (f.text.includes('INSERT INTO background_jobs')) {
        if (opts.insertFails) throw new Error('postgres down');
        return [{ id: f.values[0] }];
      }
      return [];
    }),
    $executeRaw: jest.fn(async (sql: any) => {
      sqlLog.push(flat(sql));
      return 1;
    }),
  };
  const redis: any = {
    enabled: !!opts.bullUp,
    isAvailable: () => !!opts.bullUp,
    guardQueue: async (op: () => Promise<unknown>) => op(),
  };
  const queue: any = new EventEmitter();
  queue.add = jest.fn(async (_n: string, data: any) => ({ data }));
  queue.getJob = jest.fn(async () => null);
  const svc = new JobsService(prisma, redis, opts.bullUp ? queue : undefined, undefined);
  return { svc, sqlLog, queue, prisma };
}

describe('JobsService: Redis / queue enqueue failure', () => {
  it('a queue that REJECTS the add (provider quota exhausted) lands the job in PostgreSQL and switches to PostgreSQL mode', async () => {
    const { svc, queue, sqlLog } = make({ bullUp: true });
    queue.add.mockRejectedValueOnce(new Error('ERR max requests limit exceeded'));
    expect(svc.mode()).toBe('bullmq');
    const id = await svc.enqueue('order-email', 'order-email', { orderId: 'o1' }, { dedupeKey: 'order-email:o1:order-placed' });
    expect(id).toBeTruthy();
    expect(sqlLog.some((s) => s.text.includes('INSERT INTO background_jobs'))).toBe(true);
    expect(svc.mode()).toBe('postgres'); // cooldown: the PostgreSQL worker owns jobs until BullMQ is probed again
  });

  it('a second enqueue during the cooldown never touches the rejecting queue', async () => {
    const { svc, queue } = make({ bullUp: true });
    queue.add.mockRejectedValue(new Error('ERR max requests limit exceeded'));
    await svc.enqueue('order-email', 'order-email', { orderId: 'o1' });
    queue.add.mockClear();
    await svc.enqueue('order-email', 'order-email', { orderId: 'o2' });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('when BOTH the queue and PostgreSQL fail the error propagates: a lost job is never reported as queued', async () => {
    const { svc, queue } = make({ bullUp: true, insertFails: true });
    queue.add.mockRejectedValueOnce(new Error('queue down'));
    await expect(svc.enqueue('order-email', 'order-email', { orderId: 'o1' })).rejects.toThrow(/postgres down/);
  });

  it('inside a caller transaction the job is written through the transaction client and the queue is not used', async () => {
    const { svc, queue } = make({ bullUp: true });
    const txCalls: string[] = [];
    const tx: any = {
      $queryRaw: jest.fn(async (sql: any) => {
        txCalls.push((sql.strings as string[]).join('?'));
        return [{ id: 'x' }];
      }),
    };
    await svc.enqueue('order-email', 'order-email', { orderId: 'o1' }, { tx });
    expect(txCalls.some((t) => t.includes('INSERT INTO background_jobs'))).toBe(true);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('a duplicate enqueue of the same active (order, event) is a no-op that returns null', async () => {
    const { svc, prisma } = make();
    prisma.$queryRaw.mockImplementationOnce(async () => []); // ON CONFLICT DO NOTHING returned no row
    expect(await svc.enqueue('order-email', 'order-email', { orderId: 'o1' }, { dedupeKey: 'order-email:o1:order-placed' })).toBeNull();
  });
});

describe('JobsService: BullMQ queue error events', () => {
  it("an 'error' event on a queue is handled (an unhandled EventEmitter 'error' would crash the process) and moves jobs to PostgreSQL", () => {
    const { svc, queue } = make({ bullUp: true });
    expect(queue.listenerCount('error')).toBeGreaterThan(0);
    expect(() => queue.emit('error', new Error('ERR max requests limit exceeded rediss://u:topsecret@h:6379'))).not.toThrow();
    expect(svc.mode()).toBe('postgres');
  });
});
