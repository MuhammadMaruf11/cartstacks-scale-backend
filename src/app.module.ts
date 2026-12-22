import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';

import configuration from './config/configuration';
import { validateEnv } from './config/env.validation';

import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { PrismaService } from './prisma/prisma.service';
import { SharedThrottlerStorage } from './common/throttler/shared-throttler.storage';
import { JobsModule } from './jobs/jobs.module';

import { AllExceptionsFilter } from './common/filters/http-exception.filter';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { PermissionsGuard } from './common/guards/permissions.guard';
import { CsrfGuard } from './common/guards/csrf.guard';

import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { CustomersModule } from './modules/customers/customers.module';
import { ReportsModule } from './modules/reports/reports.module';
import { CategoriesModule } from './modules/categories/categories.module';
import { AttributesModule } from './modules/attributes/attributes.module';
import { AttributeCategoriesModule } from './modules/attribute-categories/attribute-categories.module';
import { SizeChartsModule } from './modules/size-charts/size-charts.module';
import { ProductsModule } from './modules/products/products.module';
import { BulkUploadModule } from './modules/products/bulk-upload/bulk-upload.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { AbandonedCartsModule } from './modules/abandoned-carts/abandoned-carts.module';
import { IncompleteCheckoutsModule } from './modules/incomplete-checkouts/incomplete-checkouts.module';
import { CartModule } from './modules/cart/cart.module';
import { CouponsModule } from './modules/coupons/coupons.module';
import { FlashSaleModule } from './modules/flash-sale/flash-sale.module';
import { CampaignModule } from './modules/campaign/campaign.module';
import { CampaignReminderModule } from './modules/campaign-reminder/campaign-reminder.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { EmailModule } from './modules/email/email.module';
import { NewsletterModule } from './modules/newsletter/newsletter.module';
import { OrdersModule } from './modules/orders/orders.module';
import { InvoicesModule } from './modules/invoices/invoices.module';
import { PrintModule } from './modules/print/print.module';
import { InvoiceExportModule } from './modules/invoices/export/invoice-export.module';
import { InvoiceSendModule } from './modules/invoices/send/invoice-send.module';
import { OrderPdfExportModule } from './modules/orders/pdf-export/order-pdf-export.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { AccountingModule } from './modules/accounting/accounting.module';
import { DeliveryChargeModule } from './modules/delivery-charge/delivery-charge.module';
import { BannersModule } from './modules/banners/banners.module';
import { CategoryBannersModule } from './modules/category-banners/category-banners.module';
import { PopupModalModule } from './modules/popup-modal/popup-modal.module';
import { ContactModule } from './modules/contact/contact.module';
import { ContactFormFieldsModule } from './modules/contact-form-fields/contact-form-fields.module';
import { QueriesModule } from './modules/queries/queries.module';
import { SubscribersModule } from './modules/subscribers/subscribers.module';
import { PoliciesModule } from './modules/policies/policies.module';
import { SettingsModule } from './modules/settings/settings.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { MediaModule } from './modules/media/media.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { RbacModule } from './modules/rbac/rbac.module';
import { BrandsModule } from './modules/brands/brands.module';
import { StoresModule } from './modules/stores/stores.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { QuestionsModule } from './modules/questions/questions.module';
import { BackupsModule } from './modules/backups/backups.module';
import { OrderOffloadingModule } from './modules/order-offloading/order-offloading.module';
import { CsvArchiveModule } from './modules/csv-archive/csv-archive.module';
import { DbBackupModule } from './modules/db-backup/db-backup.module';
import { DbRestoreRehearsalModule } from './modules/db-restore-rehearsal/db-restore.module';
import { WishlistModule } from './modules/wishlist/wishlist.module';
import { HealthModule } from './modules/health/health.module';
import { PlatformFeaturesModule } from './modules/platform-features/platform-features.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
      validate: validateEnv,
    }),

    // P6: THROTTLE_TTL / THROTTLE_LIMIT were documented in .env.example and
    // present in configuration.ts but never actually used (values were
    // hard-coded here). Defaults are unchanged: 100 requests / 60 s per IP.
    ThrottlerModule.forRootAsync({
      inject: [ConfigService, PrismaService],
      useFactory: (config: ConfigService, prisma: PrismaService) => ({
        // strict limits are shared across instances through PostgreSQL (no Redis); see shared-throttler.storage.ts
        storage: new SharedThrottlerStorage(prisma),
        throttlers: [
          {
            ttl: (config.get<number>('throttle.ttl') ?? 60) * 1000,
            limit: config.get<number>('throttle.limit') ?? 100,
          },
        ],
      }),
    }),

    // Infra
    PrismaModule,
    RedisModule,
    JobsModule,

    // Domain modules
    AuthModule,
    UsersModule,
    CustomersModule,
    ReportsModule,
    CategoriesModule,
    AttributesModule,
    AttributeCategoriesModule,
    SizeChartsModule,
    ProductsModule,
    BulkUploadModule,
    InventoryModule,
    CartModule,
    AbandonedCartsModule,
    IncompleteCheckoutsModule,
    CouponsModule,
    FlashSaleModule,
    CampaignModule,
    CampaignReminderModule,
    NotificationsModule,
    EmailModule,
    NewsletterModule,
    OrdersModule,
    InvoicesModule,
    PrintModule,
    InvoiceExportModule,
    InvoiceSendModule,
    OrderPdfExportModule,
    PaymentsModule,
    AccountingModule,
    DeliveryChargeModule,
    BannersModule,
    CategoryBannersModule,
    PopupModalModule,
    ContactModule,
    ContactFormFieldsModule,
    QueriesModule,
    SubscribersModule,
    PoliciesModule,
    SettingsModule,
    DashboardModule,
    MediaModule,
    AnalyticsModule,
    // bikubuy RBAC FOUNDATION PHASE — see rbac.module.ts. Imported here (not
    // just wherever it's consumed) so PermissionsGuard below can resolve
    // its PermissionsService dependency application-wide.
    RbacModule,
    // PRODUCT & CATALOG PHASE — Brand/Store (Shop/Branch) management.
    BrandsModule,
    StoresModule,
    ReviewsModule,
    QuestionsModule,
    BackupsModule,
    OrderOffloadingModule,
    CsvArchiveModule,
    DbBackupModule, // Phase 09B: PostgreSQL backup engine (system.db_backup)
    DbRestoreRehearsalModule, // Phase 09DBA: restore execution into a disposable scratch database (system.db_restore_rehearsal; Super Admin only)
    WishlistModule,
    HealthModule,
    PlatformFeaturesModule, // V1.1.0 Task 08: feature flags & module enablement (read-only evaluation + admin API)
  ],
  providers: [
    // Order matters: Throttler -> Auth -> Roles -> Permissions. Permissions
    // runs last/innermost so request.user (set by JwtAuthGuard) is always
    // available by the time it needs to look up who's asking, and so the
    // coarse @Roles() account-tier check still runs first.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
    { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
  ],
})
export class AppModule {}
