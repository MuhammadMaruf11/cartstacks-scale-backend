import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { VisitorReportQueryDto } from './dto/visitor-report-query.dto';
import { VisitorReportService } from './visitor-report.service';

// PHASE 05A - ADMIN, READ-ONLY. Every route requires visitor_analytics.view (enforced server-side by the global PermissionsGuard; the
// Roles line is only the shared "back-office token" gate). Aggregates only: no visitor, session or customer identifier is returned.
// Dates: preset=today|yesterday|last_7_days|last_30_days|last_90_days|custom (+ from/to YYYY-MM-DD, Dhaka days, max 366). Default last_7_days.
@ApiTags('Visitor analytics')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
@Controller('analytics/visitors')
export class VisitorReportController {
  constructor(private readonly service: VisitorReportService) {}

  @RequirePermissions('visitor_analytics.view')
  @Get('overview')
  overview(@Query() q: VisitorReportQueryDto) {
    return this.service.overview(q);
  }

  @RequirePermissions('visitor_analytics.view')
  @Get('traffic-sources')
  trafficSources(@Query() q: VisitorReportQueryDto) {
    return this.service.trafficSources(q);
  }

  @RequirePermissions('visitor_analytics.view')
  @Get('audience')
  audience(@Query() q: VisitorReportQueryDto) {
    return this.service.audience(q);
  }

  @RequirePermissions('visitor_analytics.view')
  @Get('pages')
  pages(@Query() q: VisitorReportQueryDto) {
    return this.service.pages(q, 'popular');
  }

  @RequirePermissions('visitor_analytics.view')
  @Get('pages/landing')
  landing(@Query() q: VisitorReportQueryDto) {
    return this.service.pages(q, 'landing');
  }

  @RequirePermissions('visitor_analytics.view')
  @Get('pages/exit')
  exit(@Query() q: VisitorReportQueryDto) {
    return this.service.pages(q, 'exit');
  }

  @RequirePermissions('visitor_analytics.view')
  @Get('events')
  events(@Query() q: VisitorReportQueryDto) {
    return this.service.events(q);
  }
}
