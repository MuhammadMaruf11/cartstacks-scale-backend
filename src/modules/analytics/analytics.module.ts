import { Module } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';
import { ProductAnalyticsController } from './product-analytics.controller';
import { ProductAnalyticsService } from './product-analytics.service';
import { VisitorTrackingController } from './visitor-tracking/visitor-tracking.controller';
import { VisitorTrackingService } from './visitor-tracking/visitor-tracking.service';
import { VisitorReportController } from './visitor-reports/visitor-report.controller';
import { VisitorReportService } from './visitor-reports/visitor-report.service';
import { VisitorDataController } from './visitor-reports/visitor-data.controller';
import { VisitorDataExportService } from './visitor-reports/visitor-data-export.service';
import { VisitorRetentionService } from './visitor-reports/visitor-retention.service';
import { VisitorManagementController } from './visitor-reports/visitor-management.controller';
import { VisitorManagementService } from './visitor-reports/visitor-management.service';

@Module({
  controllers: [AnalyticsController, ProductAnalyticsController, VisitorTrackingController, VisitorReportController, VisitorDataController, VisitorManagementController],
  providers: [AnalyticsService, ProductAnalyticsService, VisitorTrackingService, VisitorReportService, VisitorDataExportService, VisitorRetentionService, VisitorManagementService],
  exports: [ProductAnalyticsService, VisitorTrackingService],
})
export class AnalyticsModule {}
