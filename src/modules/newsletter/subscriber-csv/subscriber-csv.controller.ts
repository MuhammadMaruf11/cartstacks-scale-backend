import {
  Body, Controller, DefaultValuePipe, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Query, Res, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequireAllPermissions, RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { SubscriberCsvService } from './subscriber-csv.service';
import { SubscriberCsvExportDto } from './dto/subscriber-csv.dto';
import { CSV_MAX_BYTES } from './subscriber-csv.util';
import { RequireModule } from '../../platform-features/module-enabled.decorator';

// PHASE 12B. Own route prefix (no overlap with newsletter/contacts/:id). Import routes need newsletter.import_contacts
// AND newsletter.manage_contacts (an import creates / edits contacts); export needs newsletter.export_contacts AND
// newsletter.manage_contacts (an export shows what the Contacts list shows). Neither permission lets anybody record
// consent: that stays behind newsletter.manage_consent on the contact itself. CSV downloads use @Res() so the global
// { success, data } envelope is not applied to the file.
@ApiTags('Newsletter - Subscriber CSV')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@RequireModule('newsletter')
@Controller('newsletter/subscriber-csv')
export class SubscriberCsvController {
  constructor(private readonly csv: SubscriberCsvService) {}

  private sendCsv(res: Response, fileName: string, csv: string) {
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'no-store',
      'Access-Control-Expose-Headers': 'Content-Disposition, X-Export-Rows',
    });
    res.send(csv);
  }

  @Get('template')
  @RequireAllPermissions('newsletter.import_contacts', 'newsletter.manage_contacts')
  template(@Res() res: Response) {
    this.sendCsv(res, 'cartstacks-scale-newsletter-subscribers-template.csv', this.csv.template());
  }

  @Get('sample')
  @RequireAllPermissions('newsletter.import_contacts', 'newsletter.manage_contacts')
  async sample(@Res() res: Response) {
    this.sendCsv(res, 'cartstacks-scale-newsletter-subscribers-sample.csv', await this.csv.sample());
  }

  // Needed by whoever may import OR export (the screen shows the guide to both).
  @Get('field-guide')
  @RequirePermissions('newsletter.import_contacts', 'newsletter.export_contacts')
  fieldGuide() {
    return this.csv.guide();
  }

  // POST (not GET) so a long list of selected ids fits in the body.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('export')
  @HttpCode(200)
  @RequireAllPermissions('newsletter.export_contacts', 'newsletter.manage_contacts')
  async export(@Body() body: SubscriberCsvExportDto, @CurrentUser('id') actorId: string, @Res() res: Response) {
    const f = await this.csv.export(actorId, body);
    res.set('X-Export-Rows', String(f.rows));
    this.sendCsv(res, f.fileName, f.csv);
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('preview')
  @HttpCode(200)
  @RequireAllPermissions('newsletter.import_contacts', 'newsletter.manage_contacts')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: CSV_MAX_BYTES, files: 1, fields: 2 } }))
  preview(@UploadedFile() file: { buffer: Buffer; originalname?: string; mimetype?: string } | undefined, @CurrentUser('id') actorId: string) {
    return this.csv.preview(file, actorId);
  }

  @Get('imports')
  @RequireAllPermissions('newsletter.import_contacts', 'newsletter.manage_contacts')
  list(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
  ) {
    return this.csv.listBatches(page, limit);
  }

  @Get('imports/:id')
  @RequireAllPermissions('newsletter.import_contacts', 'newsletter.manage_contacts')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.csv.getBatch(id, true);
  }

  @Get('imports/:id/error-report.csv')
  @RequireAllPermissions('newsletter.import_contacts', 'newsletter.manage_contacts')
  async errorReport(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const f = await this.csv.errorReport(id);
    this.sendCsv(res, f.fileName, f.csv);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('imports/:id/confirm')
  @HttpCode(200)
  @RequireAllPermissions('newsletter.import_contacts', 'newsletter.manage_contacts')
  confirm(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') actorId: string) {
    return this.csv.confirm(id, actorId);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('imports/:id/retry')
  @HttpCode(200)
  @RequireAllPermissions('newsletter.import_contacts', 'newsletter.manage_contacts')
  retry(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') actorId: string) {
    return this.csv.retry(id, actorId);
  }

  @Post('imports/:id/discard')
  @HttpCode(200)
  @RequireAllPermissions('newsletter.import_contacts', 'newsletter.manage_contacts')
  discard(@Param('id', ParseUUIDPipe) id: string) {
    return this.csv.discard(id);
  }
}
