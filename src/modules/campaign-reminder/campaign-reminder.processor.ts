import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { JobsService } from '../../jobs/jobs.service';
import { QUEUE_NAMES } from '../../queue/queue-names';
import { NotificationsService } from '../notifications/notifications.service';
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

  async process({ entityType, entityId, name }: ReminderJobData) {
    const label = entityType === 'flash-sale' ? 'Flash Sale' : 'Campaign';

    await this.notifications.create({
      type: 'campaign-reminder',
      message: `Reminder: the ${label} "${name}" is starting soon — get advertising/promotional activity ready.`,
      relatedId: entityId,
      relatedType: entityType,
    });

    this.logger.log(`Created reminder notification for ${entityType} ${entityId}`);
  }
}
