import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';

/**
 * ORDER-IMPORT PAYLOAD RETENTION (privacy default).
 *
 *   completed batches (COMPLETED / COMPLETED_WITH_ERRORS) : row payloads scrubbed 90 days after completion
 *   unconfirmed (PREVIEWED) or discarded (CANCELLED) batches : row payloads scrubbed 30 days after creation
 *   PROCESSING batches                                     : never scrubbed (a run / retry still needs them)
 *
 * "Scrub" = `raw` becomes {} and `normalized` NULL (this removes the customer name / phone / e-mail / address and every
 * extra CSV column the file carried) and `payloadScrubbedAt` is stamped. KEPT: batch metadata, row status, row number,
 * external order id, the error summary, the order link and the audit history. The imported ORDER and its financial /
 * stock history are never touched.
 *
 * Bounded (BATCH rows per statement), repeatable (already-scrubbed rows are skipped) and safe under concurrent
 * scheduler runs on several instances (pg advisory lock + FOR UPDATE SKIP LOCKED).
 */
export const IMPORT_RETENTION_COMPLETED_DAYS = 90;
export const IMPORT_RETENTION_PREVIEW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 500;
const MAX_LOOPS = 20; // at most BATCH * MAX_LOOPS rows per run; the next run continues
const ADVISORY_LOCK_KEY = 7310920011; // arbitrary constant, unique to this job
const RUN_EVERY_MS = 6 * 60 * 60 * 1000;
const FIRST_RUN_MS = 2 * 60 * 1000;

@Injectable()
export class OrderImportRetentionService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OrderImportRetentionService.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test' || process.env.ORDER_IMPORT_RETENTION === 'off') return;
    this.schedule(FIRST_RUN_MS);
  }

  onApplicationShutdown() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(ms: number) {
    this.timer = setTimeout(() => {
      void this.scrubExpired().catch((err) =>
        // class + message only: a database error text must never carry row content into the logs
        this.logger.error(`order-import retention failed: ${err instanceof Error ? err.name : 'error'}`),
      ).finally(() => {
        if (!this.stopped) this.schedule(RUN_EVERY_MS);
      });
    }, ms);
    this.timer.unref?.();
  }

  /** One bounded pass. Returns how many row payloads were scrubbed. */
  async scrubExpired(now = new Date()): Promise<number> {
    const completedCutoff = new Date(now.getTime() - IMPORT_RETENTION_COMPLETED_DAYS * DAY_MS);
    const previewCutoff = new Date(now.getTime() - IMPORT_RETENTION_PREVIEW_DAYS * DAY_MS);
    return this.prisma.$transaction(
      async (tx) => {
        const got: Array<{ locked: boolean }> = await tx.$queryRaw(
          Prisma.sql`SELECT pg_try_advisory_xact_lock(${ADVISORY_LOCK_KEY}::bigint) AS locked`,
        );
        if (!got[0]?.locked) return 0; // another instance is already doing it
        let total = 0;
        for (let i = 0; i < MAX_LOOPS; i++) {
          const n = Number(
            await tx.$executeRaw(Prisma.sql`
              UPDATE "order_import_rows" r
              SET "raw" = '{}'::jsonb, "normalized" = NULL, "payloadScrubbedAt" = ${now}
              WHERE r."id" IN (
                SELECT r2."id" FROM "order_import_rows" r2
                JOIN "order_import_batches" b ON b."id" = r2."batchId"
                WHERE r2."payloadScrubbedAt" IS NULL
                  AND (
                    (b."status" IN ('COMPLETED', 'COMPLETED_WITH_ERRORS') AND COALESCE(b."completedAt", b."updatedAt") < ${completedCutoff})
                    OR (b."status" IN ('PREVIEWED', 'CANCELLED') AND b."createdAt" < ${previewCutoff})
                  )
                LIMIT ${BATCH}
                FOR UPDATE OF r2 SKIP LOCKED)`),
          );
          total += n;
          if (n < BATCH) break;
        }
        return total;
      },
      { timeout: 60_000, maxWait: 5_000 },
    );
  }
}
