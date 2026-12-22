import {
  Controller,
  Get,
  Logger,
  ServiceUnavailableException,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { JobsService } from '../../jobs/jobs.service';
import { sanitizeErrorText } from '../../common/utils/sanitize-error';

const CHECK_TIMEOUT_MS = 3000;

function withTimeout<T>(p: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error(`${label} timed out after ${CHECK_TIMEOUT_MS}ms`)),
      CHECK_TIMEOUT_MS,
    );
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

// Unauthenticated, version-neutral probes for Docker / orchestrators:
//   GET /health        liveness  — the process is up and serving HTTP.
//   GET /health/ready  readiness — PostgreSQL answers (Redis / BullMQ problems are reported as "degraded" only).
// Bodies are deliberately minimal: no connection strings, versions, hostnames
// or error details are ever returned (failures are logged server-side only).
// Readiness proves connectivity, NOT that migrations are applied/correct.
@Public()
@SkipThrottle()
@Controller({ path: 'health', version: VERSION_NEUTRAL })
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly jobs: JobsService,
  ) {}

  @Get()
  live() {
    return { status: 'ok' };
  }

  // Readiness = can this instance serve traffic. Only PostgreSQL decides that (503 when it is down). Redis is an
  // optional accelerator: down / not configured / disabled is reported as "degraded" (or "disabled") and NEVER fails
  // readiness. Background jobs are in PostgreSQL: dead (exhausted) jobs are reported as a warning count, not a failure.
  @Get('ready')
  async ready() {
    const [db, cache, jobs] = await Promise.allSettled([
      withTimeout(this.prisma.$queryRaw`SELECT 1`, 'postgres'),
      this.redis.enabled
        ? withTimeout(this.redis.ping(), 'redis')
        : Promise.resolve(false),
      withTimeout(this.jobs.stats(), 'jobs'),
    ]);

    const dbOk = db.status === 'fulfilled';
    const redisState = !this.redis.enabled
      ? 'disabled'
      : cache.status === 'fulfilled' && cache.value
        ? 'up'
        : 'down';
    if (!dbOk)
      this.safeLog('error', {
        event: 'health.dependency_failure',
        dependency: 'postgres',
        error: sanitizeErrorText(db.reason),
      });
    if (redisState === 'down')
      this.safeLog('warn', {
        event: 'health.dependency_failure',
        dependency: 'redis',
        mode: 'degraded',
      });
    if (jobs.status === 'rejected')
      this.safeLog('error', {
        event: 'health.dependency_failure',
        dependency: 'jobs',
        error: sanitizeErrorText(jobs.reason),
      });

    if (!dbOk) {
      throw new ServiceUnavailableException({
        status: 'unavailable',
        checks: { database: 'down', redis: redisState },
      });
    }
    const stats = jobs.status === 'fulfilled' ? jobs.value : null;
    const dead = stats ? stats.dead : null;
    const bullFailed =
      stats && typeof stats.bullFailed === 'number' ? stats.bullFailed : null;
    const unreadable = stats?.bullUnreadable ?? [];
    // Degraded (never 503): Redis down, dead PostgreSQL jobs, failed BullMQ jobs in ANY queue, or a BullMQ queue whose
    // failed count could not be read (so "0 failed" cannot be confirmed).
    const degraded =
      redisState === 'down' ||
      jobs.status === 'rejected' ||
      (dead ?? 0) > 0 ||
      (bullFailed ?? 0) > 0 ||
      unreadable.length > 0;
    return {
      status: degraded ? 'degraded' : 'ok',
      checks: {
        database: 'up',
        redis: redisState,
        jobs: stats ? 'up' : 'down',
        deadJobs: dead,
        queueProvider: stats ? stats.mode : null,
        ...(bullFailed !== null ? { failedBullJobs: bullFailed } : {}),
        ...(stats?.bullFailedByQueue
          ? { failedBullJobsByQueue: stats.bullFailedByQueue }
          : {}),
        ...(unreadable.length > 0 ? { unreadableBullQueues: unreadable } : {}),
      },
    };
  }

  private safeLog(level: 'error' | 'warn', event: Record<string, string>) {
    try {
      this.logger[level](JSON.stringify(event));
    } catch {
      // Health reporting must not fail because logging is unavailable.
    }
  }
}
