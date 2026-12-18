import { DynamicModule, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { QUEUE_NAMES } from './queue-names';
import {
  OrderEmailBullWorker,
  CampaignReminderBullWorker,
} from './bull-workers';
import { isUsableRedisUrl, redisConnectionFromUrl } from './redis-connection';

export { QUEUE_NAMES };

/** Redis is "configured" when REDIS_URL is set and REDIS_ENABLED is not "false". Read once at module build time. */
// A malformed REDIS_URL counts as "not configured" (database-only) rather than crashing the API at boot; RedisService
// logs the reason at startup.
export const redisConfigured = () =>
  isUsableRedisUrl(process.env.REDIS_URL) &&
  (process.env.REDIS_ENABLED ?? '').toLowerCase() !== 'false';

// QUEUE PROVIDER STRATEGY (see src/jobs/jobs.service.ts):
//  - Redis configured  => BullMQ is registered exactly as before (same queues, retry/backoff, workers).
//  - Redis not configured => this module is empty; the PostgreSQL queue is the only provider.
// While Redis is configured but TEMPORARILY down, JobsService falls back to the PostgreSQL queue and relays those jobs
// into BullMQ when Redis returns.
// Background jobs: invoice PDF generation, order confirmation emails, daily sales rollup, analytics batching,
// campaign reminders. Only ORDER_EMAIL and CAMPAIGN_REMINDER have workers; the other queues are registered unchanged.
@Module({})
export class QueueModule {
  static forRoot(): DynamicModule {
    if (!redisConfigured()) return { module: QueueModule };
    return {
      module: QueueModule,
      imports: [
        BullModule.forRootAsync({
          imports: [ConfigModule],
          inject: [ConfigService],
          useFactory: (config: ConfigService) => ({
            // Explicit host/port/credentials parsed from REDIS_URL (see redis-connection.ts for why `{ url }` is not used).
            // Reconnects forever with capped backoff and a short connect timeout; workers keep BullMQ's own
            // blocking-connection settings.
            connection: redisConnectionFromUrl(
              config.get<string>('REDIS_URL') ?? process.env.REDIS_URL ?? '',
            ),
          }),
        }),
        BullModule.registerQueue(
          { name: QUEUE_NAMES.EMAIL },
          {
            name: QUEUE_NAMES.ORDER_EMAIL,
            // 6 attempts with exponential backoff from 30s (30s, 1m, 2m, 4m, 8m ~ 15 min): rides out a temporary SMTP outage.
            // JobsService passes the same values per job (ORDER_EMAIL_RETRY in jobs/order-email-job.ts).
            defaultJobOptions: {
              attempts: 6,
              backoff: { type: 'exponential', delay: 30_000 },
              removeOnComplete: true,
              removeOnFail: 50,
            },
          },
          { name: QUEUE_NAMES.INVOICE },
          { name: QUEUE_NAMES.ANALYTICS_ROLLUP },
          { name: QUEUE_NAMES.CAMPAIGN_REMINDER },
        ),
      ],
      providers: [OrderEmailBullWorker, CampaignReminderBullWorker],
      exports: [BullModule],
    };
  }
}
