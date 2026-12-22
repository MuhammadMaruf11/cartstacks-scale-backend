import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { JobsService } from '../../jobs/jobs.service';
import { PermanentJobError } from '../../jobs/job-errors';
import { QUEUE_NAMES } from '../../queue/queue-names';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notifications.contract';
import { ReminderEntityType } from './campaign-reminder.service';

interface ReminderJobData {
  entityType: ReminderEntityType;
  entityId: string;
  name: string;
}

@Injectable()
export class CampaignReminderProcessor implements OnModuleInit {
  private readonly logger = new Logger(CampaignReminderProcessor.name);

  constructor(
    private readonly notifications: NotificationsService,
    private readonly jobs: JobsService,
  ) {}

  onModuleInit() {
    this.jobs.register(QUEUE_NAMES.CAMPAIGN_REMINDER, (job) => this.process(job.payload as ReminderJobData));
  }

  async process(data: ReminderJobData) {
    // V1.1.0 Task 05: validate the payload at the consumer boundary; a malformed job can never succeed on retry.
    if (
      !data ||
      (data.entityType !== 'campaign' && data.entityType !== 'flash-sale') ||
      typeof data.entityId !== 'string' ||
      data.entityId.length === 0 ||
      typeof data.name !== 'string'
    ) {
      throw new PermanentJobError('campaign-reminder job has an invalid payload');
    }
    const { entityType, entityId, name } = data;
    const label = entityType === 'flash-sale' ? 'Flash Sale' : 'Campaign';

    await this.notifications.create({
      type: NOTIFICATION_TYPES.campaignReminder,
      message: `Reminder: the ${label} "${name}" is starting soon — get advertising/promotional activity ready.`,
      relatedId: entityId,
      relatedType: entityType,
    });

    this.logger.log(`Created reminder notification for ${entityType} ${entityId}`);
  }
}
