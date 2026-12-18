/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { JobsService } from '../jobs/jobs.service';
import { QUEUE_NAMES } from './queue-names';

// BullMQ workers (only registered when Redis is configured). They contain no business logic: they hand the job to the
// same registered handler the PostgreSQL fallback uses (JobsService.execute), which also applies the cross-backend
// completion ledger. A thrown error makes BullMQ retry with the queue's backoff, exactly as before.
@Processor(QUEUE_NAMES.ORDER_EMAIL)
export class OrderEmailBullWorker extends WorkerHost {
  constructor(private readonly jobs: JobsService) {
    super();
  }
  process(job: Job) {
    return this.jobs.execute(QUEUE_NAMES.ORDER_EMAIL, {
      id: String(job.id),
      name: job.name,
      payload: job.data,
      attempt: job.attemptsMade + 1,
    });
  }
}

@Processor(QUEUE_NAMES.CAMPAIGN_REMINDER)
export class CampaignReminderBullWorker extends WorkerHost {
  constructor(private readonly jobs: JobsService) {
    super();
  }
  process(job: Job) {
    return this.jobs.execute(QUEUE_NAMES.CAMPAIGN_REMINDER, {
      id: String(job.id),
      name: job.name,
      payload: job.data,
      attempt: job.attemptsMade + 1,
    });
  }
}
