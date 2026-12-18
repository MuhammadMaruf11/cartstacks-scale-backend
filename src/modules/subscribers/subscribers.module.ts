import { Module } from '@nestjs/common';
import { SubscribersService } from './subscribers.service';
import { SubscribersController } from './subscribers.controller';
import { NewsletterModule } from '../newsletter/newsletter.module';

@Module({
  // MarketingConsentService (suppression check on public sign-up)
  imports: [NewsletterModule],
  controllers: [SubscribersController],
  providers: [SubscribersService],
  exports: [SubscribersService],
})
export class SubscribersModule {}
