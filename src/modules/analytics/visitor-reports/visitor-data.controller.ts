import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { VisitorDataExportQueryDto, VisitorExportAuditDto, VisitorRetentionCleanupDto, VisitorRetentionQueryDto } from './dto/visitor-data-export-query.dto';
import { VisitorDataExportService } from './visitor-data-export.service';
import { VisitorRetentionService } from './visitor-retention.service';

@ApiTags('Visitor analytics data management')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Roles(Role.SUPER_ADMIN)
@Controller('analytics/visitors')
export class VisitorDataController {
  constructor(private readonly exports: VisitorDataExportService, private readonly retention: VisitorRetentionService) {}

  @RequirePermissions('visitor_analytics.view')
  @Get('data-export')
  exportPage(@Query() q: VisitorDataExportQueryDto) {
    return this.exports.page(q);
  }

  @RequirePermissions('visitor_analytics.view')
  @Post('data-export/audit')
  async auditExport(@Body() dto: VisitorExportAuditDto, @CurrentUser('id') actorId: string) {
    return this.exports.audit(dto, actorId);
  }

  @RequirePermissions('visitor_analytics.view')
  @Get('retention/preview')
  retentionPreview(@Query() q: VisitorRetentionQueryDto) {
    return this.retention.preview(q);
  }

  @Roles(Role.SUPER_ADMIN)
  @RequirePermissions('visitor_analytics.view')
  @Post('retention/cleanup')
  retentionCleanup(@Body() dto: VisitorRetentionCleanupDto, @CurrentUser('id') actorId: string) {
    return this.retention.cleanup(dto, actorId);
  }
}
