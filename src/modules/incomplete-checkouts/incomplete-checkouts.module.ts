import { Module } from '@nestjs/common';
import { NewsletterModule } from '../newsletter/newsletter.module';
import { OrdersModule } from '../orders/orders.module';
import { RbacModule } from '../rbac/rbac.module';
import { CheckoutRecoveryController, IncompleteCheckoutController } from './incomplete-checkout.controller';
import { IncompleteCheckoutDispatcher } from './incomplete-checkout.dispatcher';
import { IncompleteCheckoutService } from './incomplete-checkout.service';
import { IncompleteCheckoutSettingsService } from './incomplete-checkout.settings.service';
import { PlatformFeaturesModule } from '../platform-features/platform-features.module';

// NewsletterModule: consent / unsubscribe / messaging (same as Phase 10A). RbacModule exports AuditLogService.
// OrdersModule exports OrdersService, used ONLY for its read-only quote() so a restored checkout is priced by the same
// pipeline as a real order. Nothing in the orders module depends on this module and its code is unchanged.
@Module({
  imports: [NewsletterModule, RbacModule, OrdersModule, PlatformFeaturesModule],
  controllers: [IncompleteCheckoutController, CheckoutRecoveryController],
  providers: [IncompleteCheckoutService, IncompleteCheckoutSettingsService, IncompleteCheckoutDispatcher],
})
export class IncompleteCheckoutsModule {}
