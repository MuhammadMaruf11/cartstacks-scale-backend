import { Module } from '@nestjs/common';
import { EmailService } from './email.service';
import { EmailDeliveryService } from './email-delivery.service';

// No queue here any more: order e-mails use the PostgreSQL job queue (src/jobs) and the newsletter dispatcher is
// database-driven, so e-mail delivery never depends on Redis.
@Module({
  providers: [EmailService, EmailDeliveryService],
  exports: [EmailService, EmailDeliveryService],
})
export class EmailModule {}
