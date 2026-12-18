import {
  Controller, Get, Post, Body, Patch, Param, Delete, Query, Res,
  DefaultValuePipe, ParseIntPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import type { Response } from 'express';
import { CampaignService } from './campaign.service';
import { CreateCampaignDto } from './dto/create-campaign.dto';
import { UpdateCampaignDto } from './dto/update-campaign.dto';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';

@ApiTags('Campaign')
@Controller('campaigns')
export class CampaignController {
  constructor(private readonly service: CampaignService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Post()
  create(@Body() dto: CreateCampaignDto) {
    return this.service.create(dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Get()
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, enum: ['Active', 'Upcoming', 'Expired', 'Inactive'] })
  findAll(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit?: number,
    @Query('search') search?: string,
    @Query('status') status?: string,
  ) {
    return this.service.findAll({ page, limit, search, status });
  }

  // Declared before ':id' so 'active' isn't swallowed by that param route.
  @Public()
  @Get('active')
  findActive() {
    return this.service.findActive();
  }

  // Powers the public campaign page.
  @Public()
  @Get('active/products')
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  findActiveProducts(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(12), ParseIntPipe) limit?: number,
  ) {
    return this.service.findActiveWithProducts({ page, limit });
  }

  // PHASE 06A — CSV export of the campaign list, with the same optional `search` / `status` filters as GET /campaigns.
  // Same admin-tier gate as the list, plus the granular campaigns.view permission (checked by PermissionsGuard). It is
  // never @Public. Declared BEFORE ':id' so 'export' is not read as a campaign id. The file is sent with @Res() so the
  // global { success, data } envelope is not wrapped around it.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('campaigns.view')
  @ApiBearerAuth()
  @Get('export')
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, enum: ['Active', 'Upcoming', 'Expired', 'Inactive'] })
  async exportCsv(
    @Query('search') search: string | undefined,
    @Query('status') status: string | undefined,
    @CurrentUser('id') actorId: string | undefined,
    @Res() res: Response,
  ) {
    const f = await this.service.exportCsv({ search, status }, actorId);
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${f.fileName}"`,
      'Cache-Control': 'no-store',
      'X-Export-Rows': String(f.rows),
      'Access-Control-Expose-Headers': 'Content-Disposition, X-Export-Rows',
    });
    res.send(f.csv);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateCampaignDto) {
    return this.service.update(id, dto);
  }

  // PHASE 06B — deletion is refused (409) while the campaign is live or order lines still reference it. Admin tier (as before) plus
  // the EXISTING granular campaigns.delete permission (already in the catalog and granted to the Admin role by default).
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('campaigns.delete')
  @ApiBearerAuth()
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }
}
