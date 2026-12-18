import { Module } from '@nestjs/common';
import { CampaignService } from './campaign.service';
import { CampaignController } from './campaign.controller';
import { CampaignReminderModule } from '../campaign-reminder/campaign-reminder.module';
import { ProductLiveModule } from '../products/product-live.module';

@Module({
  imports: [CampaignReminderModule, ProductLiveModule],
  controllers: [CampaignController],
  providers: [CampaignService],
  exports: [CampaignService],
})
export class CampaignModule {}
