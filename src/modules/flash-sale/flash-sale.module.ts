import { Module } from '@nestjs/common';
import { FlashSaleService } from './flash-sale.service';
import { FlashSaleController } from './flash-sale.controller';
import { CampaignReminderModule } from '../campaign-reminder/campaign-reminder.module';
import { ProductLiveModule } from '../products/product-live.module';

@Module({
  imports: [CampaignReminderModule, ProductLiveModule],
  controllers: [FlashSaleController],
  providers: [FlashSaleService],
  exports: [FlashSaleService],
})
export class FlashSaleModule {}
