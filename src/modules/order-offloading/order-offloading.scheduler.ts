import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { OrderOffloadingService } from './order-offloading.service';

const RUN_EVERY_MS = 6 * 60 * 60 * 1000;
const FIRST_RUN_MS = 10 * 60 * 1000;

/**
 * Automatic offloading tick. Cheap when disabled (one settings read); the stale-package cleanup runs on every tick regardless. Each pass builds at most ONE package of up to
 * `batchSize` eligible orders, so the work per tick is bounded and a large backlog is drained over several ticks.
 * Set ORDER_OFFLOAD_SCHEDULER=off to disable the timer entirely (the manual "run now" still works).
 */
@Injectable()
export class OrderOffloadingScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OrderOffloadingScheduler.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly svc: OrderOffloadingService) {}

  onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test' || process.env.ORDER_OFFLOAD_SCHEDULER === 'off') return;
    this.schedule(FIRST_RUN_MS);
  }
  onApplicationShutdown() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
  private schedule(ms: number) {
    this.timer = setTimeout(() => {
      // housekeeping first and ALWAYS (even when automatic offloading is switched off); it never throws
      void this.svc
        .cleanupStale()
        .then(() => this.svc.runAuto(null))
        .then((r) => {
          if (r.ran) this.logger.log(`auto offload: checked ${r.considered}, eligible ${r.eligible}`);
        })
        .catch((e) => this.logger.error(`auto offload failed: ${e instanceof Error ? e.name : 'error'}`))
        .finally(() => {
          if (!this.stopped) this.schedule(RUN_EVERY_MS);
        });
    }, ms);
    this.timer.unref?.();
  }
}
