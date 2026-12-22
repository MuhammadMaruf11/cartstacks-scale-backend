import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Throttle } from '@nestjs/throttler';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ManualRecipientsService } from './manual-recipients.service';
import {
  ManualImportDto,
  ManualRecipientConsentDto,
  ManualRecipientInputDto,
  ManualRecipientsBulkDto,
  ManualRecipientsQueryDto,
  ManualRecipientUpdateDto,
} from './dto/create-newsletter-campaign.dto';
import { RequireModule, AlwaysAvailable } from '../platform-features/module-enabled.decorator';

/** MANUAL BULK E-MAIL recipients. Adding an address is not consent; recording consent is a separate, stricter permission. */
@ApiTags('Newsletter')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@RequireModule('newsletter')
@Controller('newsletter/manual-recipients')
export class ManualRecipientsController {
  constructor(private readonly service: ManualRecipientsService) {}

  @Get()
  @RequirePermissions('newsletter.manage_manual_recipients')
  list(@Query() q: ManualRecipientsQueryDto) {
    return this.service.list(q);
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post()
  @RequirePermissions('newsletter.manage_manual_recipients')
  create(@Body() dto: ManualRecipientInputDto, @CurrentUser('id') adminId?: string) {
    return this.service.create(dto, adminId);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('bulk')
  @RequirePermissions('newsletter.manage_manual_recipients')
  bulk(@Body() dto: ManualRecipientsBulkDto, @CurrentUser('id') adminId?: string) {
    return this.service.bulkCreate(dto, adminId);
  }

  // CSV import (replaces the old text box in the UI). Preview writes nothing; commit re-validates. Not consent.
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('import/preview')
  @RequirePermissions('newsletter.manage_manual_recipients')
  importPreview(@Body() dto: ManualImportDto) {
    return this.service.importPreview(dto.rows);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('import/commit')
  @RequirePermissions('newsletter.manage_manual_recipients')
  importCommit(@Body() dto: ManualImportDto, @CurrentUser('id') adminId?: string) {
    return this.service.importCommit(dto.rows, dto.sourceLabel, adminId);
  }

  @Patch(':id')
  @RequirePermissions('newsletter.manage_manual_recipients')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ManualRecipientUpdateDto, @CurrentUser('id') adminId?: string) {
    return this.service.update(id, dto, adminId);
  }

  @Delete(':id')
  @RequirePermissions('newsletter.manage_manual_recipients')
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') adminId?: string) {
    return this.service.remove(id, adminId);
  }

  @Post(':id/consent')
  @RequirePermissions('newsletter.manage_consent')
  consent(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ManualRecipientConsentDto, @CurrentUser('id') adminId?: string) {
    return this.service.recordConsent(id, dto, adminId);
  }

  @Post(':id/withdraw')
  @AlwaysAvailable() // compliance: consent withdrawal keeps working while the module is disabled
  @RequirePermissions('newsletter.manage_consent')
  withdraw(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') adminId?: string) {
    return this.service.withdraw(id, adminId);
  }

  @Get(':id/history')
  @RequirePermissions('newsletter.view_audit')
  history(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.history(id);
  }
}
