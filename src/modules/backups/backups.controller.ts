import { Controller, DefaultValuePipe, Get, Param, ParseIntPipe, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { pipeline } from 'stream/promises';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { BackupsService } from './backups.service';

// Scheduled backups contain every customer's data: an admin-tier account plus the existing sensitive backup permission is required.
// Neither default Admin nor Staff receives system.db_backup; Super Admin has it implicitly.
@ApiTags('Backups')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@Controller('backups')
export class BackupsController {
  constructor(private readonly backups: BackupsService) {}

  @Get() @RequirePermissions('system.db_backup')
  list(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
  ) {
    return this.backups.list(Math.max(1, page), Math.min(50, Math.max(1, limit)));
  }

  // Read-only diagnosis: pg_dump present? version compatible? directory writable? Neon pooled host?
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @Get('health') @RequirePermissions('system.db_backup')
  health() {
    return this.backups.selfCheck();
  }

  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post('run') @Roles(Role.SUPER_ADMIN) @RequirePermissions('system.db_backup')
  run() {
    return this.backups.runBackup('MANUAL');
  }

  // Uses @Res() (like the accounting CSV export) so the global { success, data } response envelope is NOT applied to the
  // file: that interceptor would wrap a returned StreamableFile in a JSON object. openForDownload() runs (and may throw an
  // ordinary JSON 404) before the first byte; once streaming has started a failure aborts the connection rather than
  // delivering a truncated file that looks complete.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Get(':id/download') @RequirePermissions('system.db_backup')
  async download(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const { stream, fileName } = await this.backups.openForDownload(id);
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'no-store',
    });
    try {
      await pipeline(stream, res);
    } catch (err) {
      res.destroy(err as Error);
    }
  }
}
