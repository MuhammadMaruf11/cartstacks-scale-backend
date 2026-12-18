import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { CampaignReminderService } from './campaign-reminder.service';
import { CampaignReminderProcessor } from './campaign-reminder.processor';

@Module({
  imports: [NotificationsModule],
  providers: [CampaignReminderService, CampaignReminderProcessor],
  exports: [CampaignReminderService],
})
export class CampaignReminderModule {}
