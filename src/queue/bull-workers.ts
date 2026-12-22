/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';
import { JobsService } from '../jobs/jobs.service';
import { isPermanentJobError, sanitizeJobError } from '../jobs/job-errors';
import { QUEUE_NAMES } from './queue-names';

// BullMQ workers (only registered when Redis is configured). They contain no business logic: they hand the job to the
// same registered handler the PostgreSQL fallback uses (JobsService.execute), which also applies the cross-backend
// completion ledger. A thrown error makes BullMQ retry with the queue's backoff, exactly as before - EXCEPT a
// PermanentJobError (V1.1.0 Task 05), which is converted to BullMQ's UnrecoverableError so it is not retried.
/** Runs one BullMQ job through the shared executor; permanent failures stop BullMQ's retries. */
export async function runBullJob(jobs: JobsService, queue: string, job: Job) {
  try {
    await jobs.execute(queue, {
      id: String(job.id),
      name: job.name,
      payload: job.data,
      attempt: job.attemptsMade + 1,
    });
  } catch (err) {
    if (isPermanentJobError(err)) throw new UnrecoverableError(sanitizeJobError(err));
    throw err;
  }
}

@Processor(QUEUE_NAMES.ORDER_EMAIL)
export class OrderEmailBullWorker extends WorkerHost {
  constructor(private readonly jobs: JobsService) {
    super();
  }
  process(job: Job) {
    return runBullJob(this.jobs, QUEUE_NAMES.ORDER_EMAIL, job);
  }
}

@Processor(QUEUE_NAMES.CAMPAIGN_REMINDER)
export class CampaignReminderBullWorker extends WorkerHost {
  constructor(private readonly jobs: JobsService) {
    super();
  }
  process(job: Job) {
    return runBullJob(this.jobs, QUEUE_NAMES.CAMPAIGN_REMINDER, job);
  }
}
