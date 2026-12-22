/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { QUEUE_NAMES } from '../queue/queue-names';
import {
  DEFAULT_JOB_BACKOFF_MS,
  DEFAULT_JOB_MAX_ATTEMPTS,
  isPermanentJobError,
  jobBackoffMs,
  sanitizeJobError,
} from './job-errors';

/**
 * BACKGROUND JOB GATEWAY: BullMQ (Redis) when it is healthy, a durable PostgreSQL queue otherwise.
 *
 * QUEUE-PROVIDER STRATEGY (every job is executed by exactly one backend at a time):
 *  - ENQUEUE: Redis configured AND healthy => BullMQ `queue.add` (same queues, retries, backoff, delays as always).
 *    Redis off / down / slow (2.5 s guard) / add failed => one INSERT into `background_jobs` (PostgreSQL). Never lost.
 *  - EXECUTE: BullMQ workers run only what is in Redis. The PostgreSQL worker runs PG jobs ONLY while Redis is not
 *    available. Claims use FOR UPDATE SKIP LOCKED + claim token, so a PG job is either executed or relayed, never both,
 *    even if two instances disagree about Redis health.
 *  - RECOVERY: when Redis is healthy again, each tick RELAYS pending PG jobs into BullMQ (claim -> `queue.add` with a
 *    deterministic jobId (BullMQ ignores a second add with the same id) and the remaining delay/attempts -> mark the
 *    PG row DONE "relayed"). A crash in between re-queues the row and the next relay re-adds the same jobId.
 *  - EXACTLY-ONCE EFFECT: every job instance has one id (`__jid`) shared by all its copies. After a handler succeeds the
 *    id is written to `job_completions`; any other copy (ambiguous Redis timeout, relay re-add, stale recovery) finds it
 *    and is skipped. Residual window: a crash between the handler's side effect and that write may repeat the job.
 *  - PostgreSQL mode: enqueue = one INSERT; failure => PENDING with exponential backoff until maxAttempts, then DEAD
 *    (kept, counted by /health/ready); a RUNNING job whose worker vanished is re-queued after STALE_MS.
 *  - Cost: one indexed query per tick (TICK_MS) per instance, only when a handler is registered.
 *  - Limitations: jobs already inside Redis cannot be read or cancelled while Redis is down; they resume when it returns.
 *  - V1.1.0 Task 05: (1) retry parity - a producer that gives no attempts/backoff now gets the PostgreSQL defaults (3 x 5 s,
 *    exponential) on BullMQ too (BullMQ alone would have run it ONCE); (2) a handler may throw PermanentJobError: PostgreSQL
 *    -> DEAD immediately, BullMQ -> UnrecoverableError (no pointless retries); (3) error text is credential-sanitised before it
 *    is stored/logged; (4) shutdown drains the in-flight tick and hands un-started claimed jobs back (attempt not charged).
 */
export type JobHandler = (job: {
  id: string;
  name: string;
  payload: any;
  attempt: number;
}) => Promise<void>;
export interface EnqueueOptions {
  delayMs?: number;
  runAt?: Date;
  maxAttempts?: number;
  backoffMs?: number;
  /** while a PENDING/RUNNING job with this key exists, enqueue is a no-op (returns null) */
  dedupeKey?: string;
  /** run inside a caller transaction */
  tx?: Prisma.TransactionClient;
}

const TICK_MS = 3000;
const BATCH = 10;
const STALE_MS = 10 * 60_000;
const DONE_RETENTION_DAYS = 3;
const LEDGER_RETENTION_DAYS = 7;
const BULL_GUARD_MS = 2500;
const RELAY_BATCH = 50;
/** After a BullMQ add fails/times out the PostgreSQL worker owns the jobs for this long, then BullMQ is probed again. */
const BULL_COOLDOWN_MS = 30_000;
/** BullMQ custom job ids must not contain ':' */
const bullId = (key: string) => key.replace(/:/g, '__');

/**
 * `queue.add` with a fixed jobId is a no-op while ANY job with that id still exists in Redis. Order e-mail jobs keep their
 * last 50 EXHAUSTED jobs (`removeOnFail: 50`), so a failed job would silently block every later enqueue of the same
 * (order, event) as a false "dedupe hit". A job in the `failed` state has used all its attempts and never completed
 * (a completed one is removed), so it is safe to drop it and add a fresh one; pending/active/delayed/completed jobs are
 * untouched and still dedupe. A concurrent enqueue that removes it first is harmless (remove errors are ignored and
 * BullMQ itself dedupes the two adds).
 */
async function addReplacingFailed(
  bq: Queue,
  name: string,
  data: unknown,
  opts: { jobId: string } & Record<string, unknown>,
) {
  const existing = await bq.getJob(opts.jobId);
  if (existing && (await existing.getState()) === 'failed') {
    await existing.remove().catch(() => undefined);
  }
  return bq.add(name, data as never, opts as never);
}
const CLEAN_EVERY_MS = 60 * 60_000;
/** Max time onModuleDestroy waits for the in-flight job (Kubernetes/docker default stop grace is 10-30 s). */
const SHUTDOWN_WAIT_MS = 20_000;

@Injectable()
export class JobsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(JobsService.name);
  private readonly handlers = new Map<string, JobHandler>(); // `${queue}` -> handler
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastClean = 0;
  /** Set by onModuleDestroy: no new claims, un-started claimed jobs go back to PENDING. */
  private closing = false;
  private inflight: Promise<void> | null = null;

  /** BullMQ queues, present only when Redis is configured (QueueModule registers them conditionally). */
  private readonly bull = new Map<string, Queue>();
  private wasBullActive: boolean | null = null;
  /** Last time a BullMQ add failed (0 = healthy). RedisService health says the cache client works; this tracks BullMQ's OWN connection. */
  private bullFailedAt = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @Optional() @InjectQueue(QUEUE_NAMES.ORDER_EMAIL) orderEmailQueue?: Queue,
    @Optional()
    @InjectQueue(QUEUE_NAMES.CAMPAIGN_REMINDER)
    reminderQueue?: Queue,
  ) {
    if (orderEmailQueue)
      this.bull.set(QUEUE_NAMES.ORDER_EMAIL, orderEmailQueue);
    if (reminderQueue)
      this.bull.set(QUEUE_NAMES.CAMPAIGN_REMINDER, reminderQueue);
    // A BullMQ Queue is an EventEmitter that emits 'error' for connection / command failures (e.g. a provider that
    // rejects every command after its quota is spent). An EventEmitter with NO 'error' listener turns that into an
    // uncaught exception, which would take the whole API down. Attach a rate-limited logger so such failures stay
    // log lines; enqueue() already falls back to PostgreSQL on its own.
    for (const [name, q] of this.bull) {
      if (typeof q.on === 'function')
        q.on('error', (err: Error) => this.logQueueError(name, err));
    }
  }

  private lastQueueErrorLogAt = 0;
  private logQueueError(queue: string, err: unknown) {
    const now = Date.now();
    this.bullFailedAt = now; // BullMQ's own connection is unhealthy: the PostgreSQL worker owns jobs until it is probed again
    if (now - this.lastQueueErrorLogAt < 30_000) return;
    this.lastQueueErrorLogAt = now;
    const msg =
      err instanceof Error
        ? sanitizeJobError(err.message.replace(/rediss?:\/\/\S+/gi, 'redis://***'))
        : 'unknown';
    this.logger.warn(`BullMQ queue "${queue}" error: ${msg}`);
  }

  /** True while BullMQ can be used right now: Redis configured, connection healthy, queues registered. */
  bullActive(): boolean {
    return (
      this.bull.size > 0 &&
      this.redis.enabled &&
      this.redis.isAvailable() &&
      // BullMQ uses its own Redis connection, separate from RedisService's. If an add just failed (bad connection
      // settings, BullMQ link down while the cache client is fine) the PostgreSQL worker runs the jobs instead of
      // leaving them PENDING forever; BullMQ is probed again after the cooldown.
      Date.now() - this.bullFailedAt >= BULL_COOLDOWN_MS
    );
  }

  /**
   * Post-commit hint: process / relay pending jobs now instead of waiting for the next timer tick (<= TICK_MS).
   * Pure latency optimisation — the outbox row is already durable, so this may be skipped or fail harmlessly.
   */
  nudge(): void {
    if (process.env.NODE_ENV === 'test' || process.env.JOBS_WORKER === 'off')
      return;
    setImmediate(() => void this.tick());
  }

  mode(): 'bullmq' | 'postgres' {
    return this.bullActive() ? 'bullmq' : 'postgres';
  }

  /** Registers the handler of one queue (one handler per queue). */
  register(queue: string, handler: JobHandler) {
    this.handlers.set(queue, handler);
  }

  onModuleInit() {
    this.logger.log(
      `Queue diagnostic: injected=${this.bull.size}, redisEnabled=${this.redis.enabled}, redisAvailable=${this.redis.isAvailable()}, mode=${this.mode()}`,
    );

    if (process.env.NODE_ENV === 'test' || process.env.JOBS_WORKER === 'off') {
      return;
    }

    this.timer = setInterval(() => void this.tick(), 3000);
    void this.tick();
  }

  /** Graceful stop: no new ticks/claims; wait (bounded) for the job currently running so it can finish and be recorded. */
  async onModuleDestroy() {
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const inflight = this.inflight;
    if (!inflight) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.logger.warn(
          `Shutdown: a job is still running after ${SHUTDOWN_WAIT_MS} ms; it stays RUNNING and is re-queued by stale recovery`,
        );
        resolve();
      }, SHUTDOWN_WAIT_MS);
    });
    await Promise.race([inflight.catch(() => undefined), timeout]);
    if (timer) clearTimeout(timer);
  }

  async enqueue(
    queue: string,
    name: string,
    payload: unknown,
    opts: EnqueueOptions = {},
  ): Promise<string | null> {
    const jid = randomUUID(); // one id for every copy of this job instance (ledger key)
    const runAt = opts.runAt ?? new Date(Date.now() + (opts.delayMs ?? 0));
    const bq = this.bull.get(queue);
    if (bq && this.bullActive() && !opts.tx) {
      try {
        const job = await this.redis.guardQueue(
          () =>
            addReplacingFailed(
              bq,
              name,
              { ...(payload as object), __jid: jid },
              {
                jobId: bullId(opts.dedupeKey ?? jid),
                delay: Math.max(0, runAt.getTime() - Date.now()),
                // Same defaults as the PostgreSQL row (maxAttempts 3, backoff 5 s): without them BullMQ ran a job ONCE.
                attempts: opts.maxAttempts ?? DEFAULT_JOB_MAX_ATTEMPTS,
                backoff: {
                  type: 'exponential',
                  delay: opts.backoffMs ?? DEFAULT_JOB_BACKOFF_MS,
                },
              },
            ),
          BULL_GUARD_MS,
        );
        this.bullFailedAt = 0;
        // BullMQ returns the EXISTING job when the jobId is already queued: that is a dedupe hit, not a new job
        return (job?.data as { __jid?: string } | undefined)?.__jid === jid
          ? jid
          : null;
      } catch (err) {
        this.bullFailedAt = Date.now();
        this.logger.warn(
          `BullMQ enqueue failed for ${queue}, using the PostgreSQL queue: ${sanitizeJobError(err)}`,
        );
        // fall through: the SAME jid is used for the PG row, so a Bull copy that did land cannot run twice (ledger)
      }
    }
    return this.enqueuePg(jid, queue, name, payload, runAt, opts);
  }

  private async enqueuePg(
    id: string,
    queue: string,
    name: string,
    payload: unknown,
    runAt: Date,
    opts: EnqueueOptions,
  ): Promise<string | null> {
    const db = opts.tx ?? this.prisma;
    const rows = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
      INSERT INTO background_jobs (id, queue, name, payload, "dedupeKey", "maxAttempts", "backoffMs", "runAt", "updatedAt")
      VALUES (${id}, ${queue}, ${name}, ${JSON.stringify(payload ?? {})}::jsonb, ${opts.dedupeKey ?? null},
              ${opts.maxAttempts ?? 3}, ${opts.backoffMs ?? 5000}, ${runAt}, now())
      ON CONFLICT ("dedupeKey") WHERE "dedupeKey" IS NOT NULL AND status IN ('PENDING', 'RUNNING') DO NOTHING
      RETURNING id`);
    if (rows.length && !opts.delayMs && !opts.runAt)
      setImmediate(() => void this.tick());
    return rows[0]?.id ?? null;
  }

  /** Removes a job that has not started yet (e.g. a reminder whose campaign was deleted). RUNNING jobs are left alone. */
  async cancelPending(
    dedupeKey: string,
    tx?: Prisma.TransactionClient,
  ): Promise<number> {
    return (tx ?? this.prisma).$executeRaw(
      Prisma.sql`DELETE FROM background_jobs WHERE "dedupeKey" = ${dedupeKey} AND status = 'PENDING'`,
    );
  }

  /** Cancels a not-yet-started job in BOTH backends (PostgreSQL row and BullMQ job). A job already inside an unreachable Redis cannot be cancelled. */
  async cancelAll(queue: string, dedupeKey: string): Promise<void> {
    await this.cancelPending(dedupeKey);
    const bq = this.bull.get(queue);
    if (!bq || !this.bullActive()) return;
    try {
      await this.redis.guardQueue(async () => {
        const job = await bq.getJob(bullId(dedupeKey));
        if (
          job &&
          ['delayed', 'waiting', 'prioritized'].includes(await job.getState())
        )
          await job.remove();
      }, BULL_GUARD_MS);
    } catch (err) {
      this.logger.warn(
        `BullMQ job ${dedupeKey} not cancelled: ${sanitizeJobError(err)}`,
      );
    }
  }

  async stats() {
    const rows = await this.prisma.$queryRaw<{ status: string; n: bigint }[]>(
      Prisma.sql`SELECT status, count(*) AS n FROM background_jobs WHERE status IN ('PENDING','RUNNING','DEAD') GROUP BY status`,
    );
    const out = { pending: 0, running: 0, dead: 0 };
    for (const r of rows)
      out[r.status.toLowerCase() as 'pending' | 'running' | 'dead'] = Number(
        r.n,
      );
    // Failed (exhausted) BullMQ jobs across EVERY queue this service produces to (ORDER_EMAIL and CAMPAIGN_REMINDER;
    // EMAIL / INVOICE / ANALYTICS_ROLLUP are registered but have no producers, so they cannot hold jobs). Reported only
    // while BullMQ is usable. Queues are read in parallel, each behind its own guard, so one slow queue cannot make the
    // health check hang and never fails the stats call. A queue that cannot be read is listed in `bullUnreadable`
    // instead of silently under-reporting the total as if it were exact.
    let bullFailed: number | undefined;
    let bullFailedByQueue: Record<string, number> | undefined;
    let bullUnreadable: string[] | undefined;
    if (this.bull.size > 0 && this.bullActive()) {
      const names = [...this.bull.keys()];
      const settled = await Promise.allSettled(
        names.map((name) =>
          this.redis.guardQueue(
            () => this.bull.get(name)!.getFailedCount(),
            BULL_GUARD_MS,
          ),
        ),
      );
      const byQueue: Record<string, number> = {};
      const unreadable: string[] = [];
      settled.forEach((r, i) => {
        if (r.status === 'fulfilled' && Number.isFinite(r.value))
          byQueue[names[i]] = r.value;
        else unreadable.push(names[i]);
      });
      if (Object.keys(byQueue).length > 0) {
        bullFailedByQueue = byQueue;
        bullFailed = Object.values(byQueue).reduce((a, b) => a + b, 0);
      }
      if (unreadable.length > 0) bullUnreadable = unreadable;
    }
    return {
      ...out,
      mode: this.mode(),
      ...(bullFailed !== undefined ? { bullFailed, bullFailedByQueue } : {}),
      ...(bullUnreadable ? { bullUnreadable } : {}),
    };
  }

  async tick() {
    if (this.running || this.closing || this.handlers.size === 0) return;
    this.running = true;
    const body = this.tickBody();
    this.inflight = body;
    try {
      await body;
    } finally {
      this.running = false;
      this.inflight = null;
    }
  }

  private async tickBody() {
    try {
      const active = this.bullActive();
      if (active !== this.wasBullActive) {
        this.logger.log(
          `Queue provider: ${active ? 'BullMQ (Redis healthy)' : 'PostgreSQL fallback'}`,
        );
        this.wasBullActive = active;
      }
      await this.recoverStale();
      if (active)
        await this.relay(); // Redis is back: hand pending PG jobs to BullMQ; the PG worker stays idle
      else {
        for (let round = 0; round < 10 && !this.closing; round++) {
          const batch = await this.claim([...this.handlers.keys()], false);
          if (batch.length === 0) break;
          for (const j of batch) {
            if (this.closing) {
              await this.release(j); // claimed but not started: hand it back, attempt not charged
              continue;
            }
            await this.run(j); // sequential: bounded load on SMTP / DB
          }
        }
      }
      await this.cleanup();
    } catch (err) {
      this.logger.error(`Job tick failed: ${sanitizeJobError(err)}`);
    }
  }

  /** PG -> BullMQ hand-off after a Redis outage. Claimed rows are RUNNING (token) so the PG worker cannot also run them. */
  private async relay() {
    const queues = [...this.bull.keys()];
    if (queues.length === 0) return;
    for (let round = 0; round < 10; round++) {
      const batch = await this.claim(queues, true);
      if (batch.length === 0) return;
      for (const j of batch) {
        const bq = this.bull.get(j.queue)!;
        try {
          await this.redis.guardQueue(
            () =>
              addReplacingFailed(
                bq,
                j.name,
                { ...(j.payload as object), __jid: j.id },
                {
                  jobId: bullId(j.dedupeKey ?? j.id),
                  delay: Math.max(0, new Date(j.runAt).getTime() - Date.now()),
                  attempts: Math.max(
                    1,
                    j.maxAttempts - Math.max(0, j.attempts - 1),
                  ),
                  backoff: { type: 'exponential', delay: j.backoffMs },
                },
              ),
            BULL_GUARD_MS,
          );
          this.bullFailedAt = 0;
          await this.prisma.$executeRaw(
            Prisma.sql`UPDATE background_jobs SET status = 'DONE', "completedAt" = now(), "lockedAt" = NULL, "claimToken" = NULL, "lastError" = 'relayed to BullMQ', "updatedAt" = now() WHERE id = ${j.id} AND "claimToken" = ${j.claimToken} AND status = 'RUNNING'`,
          );
        } catch (err) {
          this.bullFailedAt = Date.now(); // the PostgreSQL worker takes over until BullMQ is probed again
          // Redis flapped again: give the row back untouched (attempts not charged) and stop; the next tick retries
          await this.prisma.$executeRaw(
            Prisma.sql`UPDATE background_jobs SET status = 'PENDING', attempts = GREATEST(attempts - 1, 0), "lockedAt" = NULL, "claimToken" = NULL, "updatedAt" = now() WHERE id = ${j.id} AND "claimToken" = ${j.claimToken} AND status = 'RUNNING'`,
          );
          this.logger.warn(
            `Relay to BullMQ failed, job ${j.id} stays in PostgreSQL: ${sanitizeJobError(err)}`,
          );
          return;
        }
      }
    }
  }

  /**
   * The ONE place a handler is invoked (BullMQ workers and the PostgreSQL worker both call it): skips a job instance
   * that already completed on the other backend, runs the handler, then records completion.
   */
  async execute(
    queue: string,
    job: { id: string; name: string; payload: any; attempt: number },
  ): Promise<void> {
    const handler = this.handlers.get(queue);
    if (!handler) throw new Error(`no handler registered for queue ${queue}`);
    const { __jid, ...payload } = (job.payload ?? {}) as Record<
      string,
      unknown
    > & { __jid?: string };
    const key = (__jid as string | undefined) ?? job.id;
    try {
      const done = await this.prisma.$queryRaw<{ key: string }[]>(
        Prisma.sql`SELECT "key" FROM job_completions WHERE "key" = ${key}`,
      );
      if (done.length) {
        this.logger.log(
          `Job ${key} (${queue}) already completed on the other queue backend: skipped`,
        );
        return;
      }
    } catch (err) {
      this.logger.warn(
        `Completion ledger unavailable (job runs anyway): ${sanitizeJobError(err)}`,
      );
    }
    await handler({ id: key, name: job.name, payload, attempt: job.attempt });
    await this.prisma
      .$executeRaw(
        Prisma.sql`INSERT INTO job_completions ("key") VALUES (${key}) ON CONFLICT ("key") DO NOTHING`,
      )
      .catch((err: unknown) =>
        this.logger.warn(
          `Completion not recorded for ${key}: ${sanitizeJobError(err)}`,
        ),
      );
  }

  /** `forRelay`: ignore runAt (future-dated jobs move to Redis with their remaining delay) and do not charge an attempt. */
  private claim(queues: string[], forRelay: boolean) {
    return this.prisma.$queryRaw<
      {
        id: string;
        queue: string;
        name: string;
        payload: any;
        attempts: number;
        claimToken: string;
        maxAttempts: number;
        backoffMs: number;
        dedupeKey: string | null;
        runAt: Date;
      }[]
    >(Prisma.sql`
      /* jobs:claim */
      UPDATE background_jobs j
         SET status = 'RUNNING', attempts = j.attempts + ${forRelay ? 0 : 1}::int, "lockedAt" = now(), "claimToken" = gen_random_uuid()::text, "updatedAt" = now()
       WHERE j.id IN (
         SELECT id FROM background_jobs
          WHERE status = 'PENDING' AND (${forRelay}::boolean OR "runAt" <= now()) AND queue = ANY(${queues}::text[])
          ORDER BY "runAt", "createdAt" LIMIT ${forRelay ? RELAY_BATCH : BATCH}::int
          FOR UPDATE SKIP LOCKED)
      RETURNING j.id, j.queue, j.name, j.payload, j.attempts, j."claimToken", j."maxAttempts", j."backoffMs", j."dedupeKey", j."runAt"`);
  }

  private async run(j: {
    id: string;
    queue: string;
    name: string;
    payload: any;
    attempts: number;
    claimToken: string;
    maxAttempts: number;
    backoffMs: number;
  }) {
    try {
      await this.execute(j.queue, {
        id: j.id,
        name: j.name,
        payload: j.payload,
        attempt: j.attempts,
      });
    } catch (err) {
      await this.fail(j, err);
      return;
    }
    // exact-token completion: a recovered/re-claimed job is never overwritten by a stalled worker
    await this.prisma.$executeRaw(
      Prisma.sql`UPDATE background_jobs SET status = 'DONE', "completedAt" = now(), "lockedAt" = NULL, "claimToken" = NULL, "lastError" = NULL, "updatedAt" = now() WHERE id = ${j.id} AND "claimToken" = ${j.claimToken} AND status = 'RUNNING'`,
    );
  }

  private async fail(
    j: {
      id: string;
      attempts: number;
      claimToken: string;
      maxAttempts: number;
      backoffMs: number;
      queue: string;
    },
    cause: unknown,
  ) {
    // A PermanentJobError can never succeed on retry (malformed payload, validation failure): straight to DEAD.
    const permanent = isPermanentJobError(cause);
    const exhausted = permanent || j.attempts >= j.maxAttempts;
    const delay = jobBackoffMs(j.attempts, j.backoffMs);
    const err = (permanent ? 'permanent failure: ' : '') + sanitizeJobError(cause);
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE background_jobs
         SET status = ${exhausted ? 'DEAD' : 'PENDING'}, "lastError" = ${err}, "lockedAt" = NULL, "claimToken" = NULL,
             "runAt" = ${new Date(Date.now() + delay)}, "updatedAt" = now()
       WHERE id = ${j.id} AND "claimToken" = ${j.claimToken} AND status = 'RUNNING'`);
    if (exhausted)
      this.logger.error(
        `Job ${j.id} (${j.queue}) is DEAD after ${j.attempts} attempt(s)${permanent ? ' (permanent failure, not retried)' : ''}: ${err}`,
      );
    else
      this.logger.warn(
        `Job ${j.id} (${j.queue}) failed (attempt ${j.attempts}/${j.maxAttempts}), retry in ${Math.round(delay / 1000)}s: ${err}`,
      );
  }

  /** Gives a claimed-but-not-started job back to the queue (shutdown). Exact-token, attempt not charged. */
  private async release(j: { id: string; claimToken: string }) {
    await this.prisma
      .$executeRaw(
        Prisma.sql`UPDATE background_jobs SET status = 'PENDING', attempts = GREATEST(attempts - 1, 0), "lockedAt" = NULL, "claimToken" = NULL, "updatedAt" = now() WHERE id = ${j.id} AND "claimToken" = ${j.claimToken} AND status = 'RUNNING'`,
      )
      .catch(() => undefined); // worst case: stale recovery re-queues it
  }

  /** A worker that vanished leaves RUNNING rows behind: re-queue them (or DEAD when exhausted). Token cleared. */
  private async recoverStale() {
    await this.prisma.$executeRaw(Prisma.sql`
      /* jobs:stale */
      UPDATE background_jobs
         SET status = CASE WHEN attempts >= "maxAttempts" THEN 'DEAD' ELSE 'PENDING' END, "claimToken" = NULL, "lockedAt" = NULL,
             "lastError" = 'worker stopped while running this job', "runAt" = now(), "updatedAt" = now()
       WHERE status = 'RUNNING' AND "lockedAt" < now() - (${STALE_MS} * interval '1 millisecond')`);
  }

  private async cleanup() {
    if (Date.now() - this.lastClean < CLEAN_EVERY_MS) return;
    this.lastClean = Date.now();
    await this.prisma.$executeRaw(
      Prisma.sql`DELETE FROM background_jobs WHERE status = 'DONE' AND "completedAt" < now() - (${DONE_RETENTION_DAYS} * interval '1 day')`,
    );
    await this.prisma.$executeRaw(
      Prisma.sql`DELETE FROM job_completions WHERE "completedAt" < now() - (${LEDGER_RETENTION_DAYS} * interval '1 day')`,
    );
    await this.prisma.$executeRaw(
      Prisma.sql`DELETE FROM rate_limit_counters WHERE "expiresAt" < now() - interval '1 hour'`,
    );
  }
}
