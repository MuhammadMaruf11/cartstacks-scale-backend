// Worker-boundary tests: the REAL JobsService + the REAL OrderEmailProcessor, with only SMTP and the database stubbed.
import { JobsService } from '../../jobs/jobs.service';
import { OrderEmailProcessor } from './order-email.processor';
import { ORDER_EMAIL_RETRY, orderEmailJob, orderEmailDedupeKey } from '../../jobs/order-email-job';

const ORDER = {
  id: 'o1', orderNumber: 'BK000042', customerName: 'Rahim', customerEmail: 'rahim@example.com', total: 2065, subtotal: 2000,
  deliveryCharge: 65, status: 'PENDING', items: [{ productNameSnapshot: 'Helmet', quantity: 2, unitPrice: 1000, lineTotal: 2000 }], payments: [],
};

function build(opts: { order?: any; smtp?: jest.Mock } = {}) {
  const sqlLog: { text: string; values: unknown[] }[] = [];
  const claimRows: any[][] = [];
  const flat = (sql: any) => ({ text: (sql.strings as string[]).join('?'), values: sql.values as unknown[] });
  const prisma: any = {
    order: { findUnique: jest.fn(async () => (opts.order === undefined ? ORDER : opts.order)) },
    $queryRaw: jest.fn(async (sql: any) => { const f = flat(sql); sqlLog.push(f); return f.text.includes('jobs:claim') ? claimRows.shift() ?? [] : []; }),
    $executeRaw: jest.fn(async (sql: any) => { sqlLog.push(flat(sql)); return 1; }),
  };
  const redis: any = { enabled: false, isAvailable: () => false, guardQueue: async (op: any) => op() };
  const jobs = new JobsService(prisma, redis, undefined, undefined);
  const smtp = opts.smtp ?? jest.fn(async () => ({ messageId: '<m1@smtp>', accepted: ['rahim@example.com'], rejected: [] }));
  const proc = new OrderEmailProcessor(prisma, { send: smtp } as any, jobs);
  proc.onModuleInit();
  const pgJob = (over: any = {}) => ({ id: 'j1', queue: 'order-email', name: 'order-email', payload: { orderId: 'o1', event: 'order-placed' }, attempts: 1, claimToken: 'tok', maxAttempts: 6, backoffMs: 30000, ...over });
  return { jobs, proc, prisma, smtp, sqlLog, claimRows, pgJob };
}

describe('order e-mail worker (PostgreSQL queue path)', () => {
  it('delivers the confirmation to the order\'s e-mail, then marks the job DONE and records the completion', async () => {
    const h = build(); h.claimRows.push([h.pgJob()]);
    await h.jobs.tick();
    expect(h.smtp).toHaveBeenCalledTimes(1);
    expect(h.smtp.mock.calls[0][0]).toMatchObject({ to: 'rahim@example.com' });
    expect(h.smtp.mock.calls[0][0].subject).toContain('BK000042');
    expect(h.sqlLog.some((s) => s.text.includes("status = 'DONE'"))).toBe(true);
    expect(h.sqlLog.some((s) => s.text.includes('INSERT INTO job_completions'))).toBe(true);
  });

  it('SMTP unavailable: the job is NOT completed; it is re-queued PENDING with 30 s backoff (never recorded as sent)', async () => {
    const h = build({ smtp: jest.fn(async () => { throw new Error('connect ECONNREFUSED smtp'); }) });
    h.claimRows.push([h.pgJob({ attempts: 1 })]);
    const before = Date.now();
    await h.jobs.tick();
    const upd = h.sqlLog.find((s) => s.text.includes('"lastError"') && s.text.includes('WHERE id'))!;
    expect(upd.values[0]).toBe('PENDING');
    expect(String(upd.values[1])).toContain('ECONNREFUSED');
    expect((upd.values[2] as Date).getTime() - before).toBeGreaterThanOrEqual(29_000);
    expect(h.sqlLog.some((s) => s.text.includes('INSERT INTO job_completions'))).toBe(false);
  });

  it('SMTP recovers on a later attempt: the retried job sends exactly once', async () => {
    const smtp = jest.fn()
      .mockRejectedValueOnce(new Error('421 try later'))
      .mockResolvedValue({ messageId: '<m2>', accepted: ['rahim@example.com'], rejected: [] });
    const h = build({ smtp });
    h.claimRows.push([h.pgJob({ attempts: 1 })], [h.pgJob({ attempts: 2 })]);
    await h.jobs.tick(); await h.jobs.tick();
    expect(smtp).toHaveBeenCalledTimes(2);
    expect(h.sqlLog.filter((s) => s.text.includes('INSERT INTO job_completions'))).toHaveLength(1);
  });

  it('exhausted retries leave the job DEAD for an operator instead of dropping it', async () => {
    const h = build({ smtp: jest.fn(async () => { throw new Error('535 auth failed'); }) });
    h.claimRows.push([h.pgJob({ attempts: ORDER_EMAIL_RETRY.maxAttempts })]);
    await h.jobs.tick();
    const upd = h.sqlLog.find((s) => s.text.includes('"lastError"') && s.text.includes('WHERE id'))!;
    expect(upd.values[0]).toBe('DEAD');
  });

  it('no customer e-mail: processed but explicitly NOT sent; order missing: skipped; nothing throws', async () => {
    const a = build({ order: { ...ORDER, customerEmail: null } });
    expect(await a.proc.process({ name: 'order-email', payload: { orderId: 'o1', event: 'order-placed' } })).toBe('skipped-no-recipient');
    expect(a.smtp).not.toHaveBeenCalled();
    const b = build({ order: null });
    expect(await b.proc.process({ name: 'order-email', payload: { orderId: 'gone', event: 'order-placed' } })).toBe('skipped-order-missing');
  });

  it('only a send ACCEPTED by SMTP returns "sent"', async () => {
    const h = build();
    expect(await h.proc.process({ name: 'order-email', payload: { orderId: 'o1', event: 'order-placed' }, attempt: 1 })).toBe('sent');
  });

  it('a job already completed on the other backend (BullMQ vs PostgreSQL) is skipped: no duplicate e-mail', async () => {
    const h = build();
    h.prisma.$queryRaw.mockImplementation(async (sql: any) => ((sql.strings as string[]).join('?').includes('FROM job_completions') ? [{ key: 'j1' }] : []));
    await h.jobs.execute('order-email', { id: 'j1', name: 'order-email', payload: { orderId: 'o1', event: 'order-placed' }, attempt: 1 });
    expect(h.smtp).not.toHaveBeenCalled();
  });
});

describe('order e-mail job contract', () => {
  it('one logical e-mail per (order,event) with the long retry policy', () => {
    const j = orderEmailJob('o1', 'order-placed');
    expect(j).toMatchObject({ queue: 'order-email', name: 'order-email', payload: { orderId: 'o1', event: 'order-placed' } });
    expect(j.options).toEqual({ dedupeKey: orderEmailDedupeKey('o1', 'order-placed'), maxAttempts: 6, backoffMs: 30000 });
  });
});
