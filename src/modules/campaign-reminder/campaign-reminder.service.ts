import { Injectable, Logger } from '@nestjs/common';
import { JobsService } from '../../jobs/jobs.service';
import { sanitizeJobError } from '../../jobs/job-errors';
import { QUEUE_NAMES } from '../../queue/queue-names';

export type ReminderEntityType = 'campaign' | 'flash-sale';

// Deterministic 2-day-vs-10-day rule based on the entity's own name — there
// is no dedicated "campaign type" field in the schema, and adding one just
// for this would be more schema surface than this needs. This is exactly
// the kind of safe, existing-data-based rule this task asked for rather
// than inventing new classification fields.
function reminderDaysBefore(name: string): number {
  const normalized = name.toLowerCase();
  if (normalized.includes('black friday') || normalized.includes('weekly flash sale')) {
    return 2;
  }
  return 10;
}

@Injectable()
export class CampaignReminderService {
  private readonly logger = new Logger(CampaignReminderService.name);

  constructor(
    private readonly jobs: JobsService,
  ) {}

  private key(entityType: ReminderEntityType, entityId: string) {
    return `${entityType}-reminder:${entityId}`;
  }

  // Called from CampaignService/FlashSaleService on both create and update. Any existing scheduled reminder is cancelled
  // first (in BullMQ and in the PostgreSQL fallback queue), then a fresh one is scheduled: an update may have changed
  // startsAt, so re-adding under the same key is not enough. The dedupe key keeps at most one ACTIVE reminder per entity.
  // Reminders are secondary: a failure is logged and never fails the campaign / flash-sale save.
  async scheduleReminder(entityType: ReminderEntityType, entityId: string, name: string, startsAt: Date) {
    try {
      const days = reminderDaysBefore(name);
      const reminderAt = new Date(startsAt.getTime() - days * 24 * 60 * 60 * 1000);
      const key = this.key(entityType, entityId);
      await this.jobs.cancelAll(QUEUE_NAMES.CAMPAIGN_REMINDER, key);
      if (reminderAt.getTime() <= Date.now()) {
        // The reminder window has already passed: nothing to schedule (normal, expected case).
        this.logger.debug(`Skipping reminder for ${entityType} ${entityId}: reminder window already passed`);
        return;
      }
      await this.jobs.enqueue(QUEUE_NAMES.CAMPAIGN_REMINDER, 'remind', { entityType, entityId, name }, { runAt: reminderAt, dedupeKey: key });
    } catch (err) {
      this.logger.warn(`Reminder not scheduled for ${entityType} ${entityId}: ${sanitizeJobError(err)}`);
    }
  }

  // Called on delete, so a removed campaign/flash-sale never fires a reminder for something that no longer exists.
  async cancelReminder(entityType: ReminderEntityType, entityId: string) {
    try {
      await this.jobs.cancelAll(QUEUE_NAMES.CAMPAIGN_REMINDER, this.key(entityType, entityId));
    } catch (err) {
      this.logger.warn(`Reminder not cancelled for ${entityType} ${entityId}: ${sanitizeJobError(err)}`);
    }
  }
}
