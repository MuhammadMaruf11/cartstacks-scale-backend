import { Module } from '@nestjs/common';
import { OrderPlatformService } from './platform/order-platform.service';
import { OrdersService } from './orders.service';
import { OrdersController } from './orders.controller';
import { OrdersBulkController } from './orders-bulk.controller';
import { OrdersBulkService } from './orders-bulk.service';
import { CouponsModule } from '../coupons/coupons.module';
import { EmailModule } from '../email/email.module';
import { OrderEmailProcessor } from './order-email.processor';
import { RbacModule } from '../rbac/rbac.module';
import { ProductLiveModule } from '../products/product-live.module';
import { OrderOriginService } from './order-origin.service';
import { OrderNumberingService } from './numbering/order-numbering.service';
import { OrderNumberingController } from './numbering/order-numbering.controller';
import { NotificationsModule } from '../notifications/notifications.module';
import { OrderImportController } from './import/order-import.controller';
import { OrderImportService } from './import/order-import.service';
import { HistoricalOrderImportController } from './historical-import/historical-import.controller';
import { HistoricalOrderImportService } from './historical-import/historical-import.service';
import { OrderImportRetentionService } from './import/order-import-retention.service';
import { OrderCrudService } from './crud/order-crud.service';
import { OrderManageService } from './crud/order-manage.service';
import { OrdersManageController } from './crud/orders-manage.controller';
import { OrderBulkActionsService } from './bulk-actions/order-bulk-actions.service';
import { OrderBulkCsvController } from './bulk-csv/order-bulk-csv.controller';
import { OrderBulkCsvService } from './bulk-csv/order-bulk-csv.service';
import { OrdersWebsiteController } from './crud/orders-website.controller';
import { OrdersThirdPartyController } from './crud/orders-third-party.controller';
// Mini Phase 05: customer order history (opened from Customer Information on the Order Details page)
import { OrderCustomerHistoryController } from './customer-history/customer-order-history.controller';
import { OrderCustomerHistoryService } from './customer-history/customer-order-history.service';

@Module({
  // EmailModule for EmailService (actually sending); QueueModule for the
  // dedicated ORDER_EMAIL queue this module's own processor listens on —
  // see queue.module.ts's comment on why order emails get their own queue
  // rather than reusing EMAIL (which NewsletterProcessor already owns).
  // RbacModule for PermissionsService — see the orders.force_process check
  // in OrdersService.updateStatus() (section 7 of the RBAC foundation
  // phase).
  // ProductLiveModule: live stock events after order-driven stock changes.
  imports: [
    CouponsModule,
    EmailModule,
    RbacModule,
    ProductLiveModule,
    NotificationsModule,
  ],
  controllers: [
    // OrderImportController first: 'orders/imports' must be matched before 'orders/:id'.
    OrderImportController,
    // PHASE 08A: 'orders/historical-imports' must also be matched before 'orders/:id'.
    HistoricalOrderImportController,
    // 11EF: 'orders/bulk-csv' must also be matched before 'orders/:id'.
    OrderBulkCsvController,
    // 11EB: 'orders/website' and 'orders/third-party' must also be matched before 'orders/:id'.
    OrdersManageController,
    OrdersWebsiteController,
    OrdersThirdPartyController,
    // 11EG: 'orders/bulk/restore' must be matched BEFORE OrdersController's 'orders/:id/restore' (which would read "bulk" as an
    // order id). The bulk controller only has POST routes under the literal 'orders/bulk' prefix.
    OrdersBulkController,
    OrdersController,
    // Mini Phase 05: 'orders/:id/customer-orders' + 'orders/:id/customer-summary' (two path segments, so never captured by ':id')
    OrderCustomerHistoryController,
    OrderNumberingController,
  ],
  providers: [
    OrdersService,
    OrderEmailProcessor,
    OrdersBulkService,
    OrderOriginService,
    OrderNumberingService,
    OrderImportService,
    // PHASE 08A: historical order import (backend foundation)
    HistoricalOrderImportService,
    OrderCrudService,
    // 11EK: unified create / edit
    OrderManageService,
    OrderBulkCsvService,
    // 11EG: bulk payment / edit / delete / restore / export
    OrderBulkActionsService,
    // 11EE: unified platform identity
    OrderPlatformService,
    // Phase 09 retention: scrubs import row payloads (90 days completed / 30 days unconfirmed-or-discarded)
    OrderImportRetentionService,
    // Mini Phase 05: read-only customer order history
    OrderCustomerHistoryService,
  ],
  exports: [OrdersService],
})
export class OrdersModule {}
