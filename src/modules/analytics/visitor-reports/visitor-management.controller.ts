import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { VisitorBulkDeleteDto, VisitorBulkDeletePreviewDto, VisitorDeleteDto, VisitorManagementQueryDto } from './dto/visitor-management-query.dto';
import { VisitorManagementService } from './visitor-management.service';

@ApiTags('Visitor data management')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Roles(Role.SUPER_ADMIN)
@RequirePermissions('visitor_analytics.view')
@Controller('analytics/visitors/manage')
export class VisitorManagementController {
  constructor(private readonly service: VisitorManagementService) {}

  @Get()
  list(@Query() query: VisitorManagementQueryDto) { return this.service.list(query); }

  @Get('visitors/:id')
  visitor(@Param('id', new ParseUUIDPipe()) id: string, @Query() query: VisitorManagementQueryDto) {
    return this.service.visitorDetail(id, query);
  }

  @Delete('visitors/:id')
  deleteVisitor(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: VisitorDeleteDto, @CurrentUser('id') actorId: string) {
    return this.service.deleteVisitor(id, dto, actorId);
  }

  @Post('bulk-delete/preview')
  previewBulkDelete(@Body() dto: VisitorBulkDeletePreviewDto) { return this.service.previewBulkDelete(dto); }

  @Post('bulk-delete')
  deleteSelectedVisitors(@Body() dto: VisitorBulkDeleteDto, @CurrentUser('id') actorId: string) {
    return this.service.deleteSelectedVisitors(dto, actorId);
  }
}
