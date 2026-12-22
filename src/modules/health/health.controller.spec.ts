import { ServiceUnavailableException } from '@nestjs/common';
import { HealthController } from './health.controller';

function make(dbOk: boolean, redisOk: boolean, enabled = true, deadJobs = 0) {
  const prisma = {
    $queryRaw: jest
      .fn()
      .mockImplementation(() =>
        dbOk
          ? Promise.resolve([{ '?column?': 1 }])
          : Promise.reject(new Error('postgres://user:secret@db down')),
      ),
  };
  const redis = {
    enabled,
    ping: jest.fn().mockImplementation(async () => redisOk),
  };
  const jobs = {
    stats: jest
      .fn()
      .mockResolvedValue({
        pending: 0,
        running: 0,
        dead: deadJobs,
        mode: enabled && redisOk ? 'bullmq' : 'postgres',
      }),
  };
  return new HealthController(prisma as any, redis as any, jobs as any);
}

describe('HealthController', () => {
  it('liveness does not touch dependencies', () => {
    expect(make(false, false).live()).toEqual({ status: 'ok' });
  });

  it('ready is ok when postgres and redis answer', async () => {
    const res = await make(true, true).ready();
    expect(res).toEqual({
      status: 'ok',
      checks: {
        database: 'up',
        redis: 'up',
        jobs: 'up',
        deadJobs: 0,
        queueProvider: 'bullmq',
      },
    });
  });

  it('ready stays up (degraded) when only redis is down', async () => {
    const res = await make(true, false).ready();
    expect(res).toEqual({
      status: 'degraded',
      checks: {
        database: 'up',
        redis: 'down',
        jobs: 'up',
        deadJobs: 0,
        queueProvider: 'postgres',
      },
    });
  });

  it('ready returns 503 naming only which dependency is down, never error details', async () => {
    let err: any;
    try {
      await make(false, true).ready();
    } catch (e) {
      err = e;
    }
    expect(err instanceof ServiceUnavailableException).toBe(true);
    const body = JSON.stringify(err.getResponse());
    expect(body.includes('"database":"down"')).toBe(true);
    expect(body.includes('"redis":"up"')).toBe(true);
    expect(body.includes('secret')).toBe(false);
  });

  it('Redis NOT configured / disabled: ready is ok (redis reported as "disabled"), never degraded or 503', async () => {
    const res = await make(true, false, false).ready();
    expect(res).toEqual({
      status: 'ok',
      checks: {
        database: 'up',
        redis: 'disabled',
        jobs: 'up',
        deadJobs: 0,
        queueProvider: 'postgres',
      },
    });
  });

  it('exhausted (dead) jobs make readiness "degraded" but never fail it', async () => {
    const res = await make(true, false, false, 2).ready();
    expect(res).toMatchObject({
      status: 'degraded',
      checks: { redis: 'disabled', deadJobs: 2 },
    });
  });

  describe('BullMQ failed jobs', () => {
    function withStats(stats: Record<string, unknown>) {
      const prisma = {
        $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
      };
      const redis = { enabled: true, ping: jest.fn().mockResolvedValue(true) };
      const jobs = {
        stats: jest
          .fn()
          .mockResolvedValue({
            pending: 0,
            running: 0,
            dead: 0,
            mode: 'bullmq',
            ...stats,
          }),
      };
      return new HealthController(prisma as any, redis as any, jobs as any);
    }

    it('failed jobs in any queue (e.g. only CAMPAIGN_REMINDER) make readiness degraded, never 503', async () => {
      const res = await withStats({
        bullFailed: 4,
        bullFailedByQueue: { 'order-email': 0, 'campaign-reminder': 4 },
      }).ready();
      expect(res.status).toBe('degraded');
      expect(res.checks).toMatchObject({
        database: 'up',
        failedBullJobs: 4,
        failedBullJobsByQueue: { 'order-email': 0, 'campaign-reminder': 4 },
      });
    });

    it('zero failed jobs in every queue stays ok', async () => {
      const res = await withStats({
        bullFailed: 0,
        bullFailedByQueue: { 'order-email': 0, 'campaign-reminder': 0 },
      }).ready();
      expect(res.status).toBe('ok');
      expect(res.checks).toMatchObject({ failedBullJobs: 0 });
    });

    it('a queue whose failed count could not be read is reported and degrades readiness (0 cannot be confirmed)', async () => {
      const res = await withStats({
        bullFailed: 0,
        bullFailedByQueue: { 'order-email': 0 },
        bullUnreadable: ['campaign-reminder'],
      }).ready();
      expect(res.status).toBe('degraded');
      expect(res.checks).toMatchObject({
        unreadableBullQueues: ['campaign-reminder'],
      });
    });

    it('Redis unavailable stays an optional degraded condition: database is up and readiness does not throw', async () => {
      const res = await make(true, false).ready();
      expect(res.status).toBe('degraded');
      expect(res.checks.database).toBe('up');
    });
  });
  describe('Redis and queue unavailable', () => {
    it('Redis ping that rejects (provider rejecting commands) is "down" + degraded, never 503 and never throws', async () => {
      const prisma = {
        $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
      };
      const redis = {
        enabled: true,
        ping: jest
          .fn()
          .mockRejectedValue(new Error('ERR max requests limit exceeded')),
      };
      const jobs = {
        stats: jest
          .fn()
          .mockResolvedValue({
            pending: 3,
            running: 0,
            dead: 0,
            mode: 'postgres',
          }),
      };
      const res: any = await new HealthController(
        prisma as any,
        redis as any,
        jobs as any,
      ).ready();
      expect(res.status).toBe('degraded');
      expect(res.checks).toMatchObject({
        database: 'up',
        redis: 'down',
        queueProvider: 'postgres',
      });
    });

    it('a jobs.stats() failure is reported as jobs "down" (queueProvider null) without failing readiness', async () => {
      const prisma = {
        $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
      };
      const redis = { enabled: true, ping: jest.fn().mockResolvedValue(false) };
      const jobs = {
        stats: jest.fn().mockRejectedValue(new Error('stats failed')),
      };
      const res: any = await new HealthController(
        prisma as any,
        redis as any,
        jobs as any,
      ).ready();
      expect(res).toMatchObject({
        status: 'degraded',
        checks: {
          database: 'up',
          redis: 'down',
          jobs: 'down',
          deadJobs: null,
          queueProvider: null,
        },
      });
    });

    it('job stats failure is degraded even if Redis is disabled', async () => {
      const prisma = {
        $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
      };
      const redis = { enabled: false, ping: jest.fn() };
      const jobs = {
        stats: jest.fn().mockRejectedValue(new Error('password=private')),
      };
      const res: any = await new HealthController(
        prisma as any,
        redis as any,
        jobs as any,
      ).ready();
      expect(res.status).toBe('degraded');
      expect(res.checks).toMatchObject({
        database: 'up',
        redis: 'disabled',
        jobs: 'down',
      });
    });

    it('the response never contains connection strings or error text', async () => {
      const prisma = {
        $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
      };
      const redis = {
        enabled: true,
        ping: jest
          .fn()
          .mockRejectedValue(new Error('rediss://u:topsecret@h:6379 refused')),
      };
      const jobs = {
        stats: jest
          .fn()
          .mockResolvedValue({
            pending: 0,
            running: 0,
            dead: 0,
            mode: 'postgres',
          }),
      };
      const res = await new HealthController(
        prisma as any,
        redis as any,
        jobs as any,
      ).ready();
      expect(JSON.stringify(res)).not.toMatch(/topsecret|rediss:/);
    });
  });
});
