import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ThrottlerStorage } from '@nestjs/throttler';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { PrismaService } from '../../prisma/prisma.service';

type Record_ = { totalHits: number; timeToExpire: number; isBlocked: boolean; timeToBlockExpire: number };

/**
 * RATE LIMIT STORAGE WITHOUT REDIS.
 *
 *  - STRICT limits (<= STRICT_MAX hits per window: login, sign-up, unsubscribe, order submit, contact, reviews,
 *    backups ...) are counted in PostgreSQL with ONE atomic upsert, so the limit is shared by every app instance
 *    (N instances do not multiply it) and survives restarts. Only these low-volume, abuse-sensitive routes touch the DB.
 *  - High-volume limits (the global 100/min default, one-click unsubscribe at 300) stay in process memory: a database
 *    write per catalogue request would be a bottleneck. These are generous anti-flood limits, not security gates.
 *  - If the database call fails, the request is counted in memory instead (still limited, per instance) and a warning
 *    is logged: a DB hiccup neither disables protection nor takes the endpoint down.
 */
export const STRICT_MAX = 30;

@Injectable()
export class SharedThrottlerStorage implements ThrottlerStorage {
  private readonly logger = new Logger(SharedThrottlerStorage.name);
  private readonly memory = new ThrottlerStorageService();
  private lastWarn = 0;

  constructor(private readonly prisma: PrismaService) {}

  async increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string): Promise<Record_> {
    if (limit > STRICT_MAX) return this.memory.increment(key, ttl, limit, blockDuration, throttlerName) as Promise<Record_>;
    try {
      const k = `${throttlerName}:${key}`.slice(0, 200);
      const rows = await this.prisma.$queryRaw<{ hits: number; ttl_ms: number }[]>(Prisma.sql`
        INSERT INTO rate_limit_counters ("key", hits, "expiresAt")
        VALUES (${k}, 1, now() + (${ttl} * interval '1 millisecond'))
        ON CONFLICT ("key") DO UPDATE SET
          hits = CASE WHEN rate_limit_counters."expiresAt" <= now() THEN 1 ELSE rate_limit_counters.hits + 1 END,
          "expiresAt" = CASE WHEN rate_limit_counters."expiresAt" <= now() THEN now() + (${ttl} * interval '1 millisecond') ELSE rate_limit_counters."expiresAt" END
        RETURNING hits, (extract(epoch FROM ("expiresAt" - now())) * 1000)::int AS ttl_ms`);
      const hits = Number(rows[0].hits);
      const remaining = Math.max(0, Number(rows[0].ttl_ms));
      const blocked = hits > limit;
      return { totalHits: hits, timeToExpire: remaining, isBlocked: blocked, timeToBlockExpire: blocked ? remaining : 0 };
    } catch (err) {
      if (Date.now() - this.lastWarn > 30_000) {
        this.lastWarn = Date.now();
        this.logger.warn(`Shared rate limiter unavailable, counting in memory: ${err instanceof Error ? err.message : err}`);
      }
      return this.memory.increment(key, ttl, limit, blockDuration, throttlerName) as Promise<Record_>;
    }
  }
}
