import { Body, Controller, Get, HttpCode, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { BackupListQueryDto, StartBackupDto } from './dto/db-backup.dto';
import { DbBackupService } from './db-backup.service';

// A database backup contains EVERYTHING (customers, credentials hashes, orders). Authorization is enforced on the server:
// signed-in admin-tier account + the dedicated, sensitive `system.db_backup` key on EVERY route (it is not granted to the
// default Admin or Staff roles; Super Admin has it implicitly). The global JWT / roles / permissions guards run as well; the
// explicit JwtAuthGuard is belt and braces.
@ApiTags('Database backup (09B)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@Controller('db-backup')
export class DbBackupController {
  constructor(private readonly svc: DbBackupService) {}

  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  @Get('health') @RequirePermissions('system.db_backup')
  health() { return this.svc.health(); }

  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post('jobs') @HttpCode(202) @RequirePermissions('system.db_backup')
  start(@Body() dto: StartBackupDto, @CurrentUser('id') actorId: string) { return this.svc.start(dto, actorId); }

  @Get('jobs') @RequirePermissions('system.db_backup')
  list(@Query() q: BackupListQueryDto) { return this.svc.list(q.page, q.limit); }

  @Get('jobs/:id') @RequirePermissions('system.db_backup')
  get(@Param('id') id: string) { return this.svc.get(id); }

  // @Res(): the global { success, data } envelope must NOT wrap a file stream. The service authorizes and audits BEFORE the first
  // byte; a failure once streaming started aborts the connection (a truncated file must never look complete).
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Get('jobs/:id/download') @RequirePermissions('system.db_backup')
  async download(@Param('id') id: string, @CurrentUser('id') actorId: string, @Res() res: Response) {
    const d = await this.svc.download(id, actorId);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(d.bytes));
    res.setHeader('Content-Disposition', `attachment; filename="${d.fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    d.stream.on('error', () => res.destroy());
    res.on('close', () => d.stream.destroy());
    d.stream.pipe(res);
  }
}
