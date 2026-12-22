import { Module } from '@nestjs/common';
import { NewsletterService } from './newsletter.service';
import { NewsletterController } from './newsletter.controller';
import { UnsubscribeController } from './unsubscribe.controller';
import { NewsletterDispatcher } from './newsletter.dispatcher';
import { MessagingService } from './messaging.service';
import { MarketingConsentService } from './marketing-consent.service';
import { ManualRecipientsController } from './manual-recipients.controller';
import { ManualRecipientsService } from './manual-recipients.service';
import { NewsletterEventsController } from './newsletter-events.controller';
import { NewsletterEventsHub } from './newsletter-events.hub';
import { SubscriberCsvController } from './subscriber-csv/subscriber-csv.controller';
import { SubscriberCsvService } from './subscriber-csv/subscriber-csv.service';
import { EmailModule } from '../email/email.module';
import { RbacModule } from '../rbac/rbac.module';
import { PlatformFeaturesModule } from '../platform-features/platform-features.module';

@Module({
  // RbacModule provides AuditLogService (consent changes, imports and campaign actions are audited)
  imports: [EmailModule, RbacModule, PlatformFeaturesModule],
  controllers: [NewsletterController, UnsubscribeController, ManualRecipientsController, NewsletterEventsController, SubscriberCsvController],
  providers: [NewsletterService, NewsletterDispatcher, MessagingService, MarketingConsentService, ManualRecipientsService, NewsletterEventsHub, SubscriberCsvService],
  exports: [NewsletterService, MarketingConsentService, MessagingService],
})
export class NewsletterModule {}
