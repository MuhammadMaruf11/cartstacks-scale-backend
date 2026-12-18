import { Module } from '@nestjs/common';
import { NewsletterModule } from '../newsletter/newsletter.module';
import { RbacModule } from '../rbac/rbac.module';
import { AbandonedCartController, CartRecoveryController } from './abandoned-cart.controller';
import { AbandonedCartDispatcher } from './abandoned-cart.dispatcher';
import { AbandonedCartService } from './abandoned-cart.service';
import { AbandonedCartSettingsService } from './abandoned-cart.settings.service';

// RbacModule exports AuditLogService.
@Module({
  imports: [NewsletterModule, RbacModule],
  controllers: [AbandonedCartController, CartRecoveryController],
  providers: [AbandonedCartService, AbandonedCartSettingsService, AbandonedCartDispatcher],
})
export class AbandonedCartsModule {}
