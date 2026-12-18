import { Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { DbBackupVerificationService } from './db-backup.verification.service';

// PHASE 09CB. Same authorization as the backup itself: admin-tier account + the existing, highest-sensitivity `system.db_backup` key on
// EVERY route (no new permission; not granted to Admin or Staff by default). Verification is read-only and never contacts a database.
@ApiTags('Database backup verification (09CB)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@Controller('db-backup')
export class DbBackupVerificationController {
  constructor(private readonly svc: DbBackupVerificationService) {}

  @Throttle({ default: { limit: 4, ttl: 60_000 } })
  @Post('jobs/:id/verifications') @HttpCode(202) @RequirePermissions('system.db_backup')
  start(@Param('id') id: string, @CurrentUser('id') actorId: string) { return this.svc.start(id, actorId); }

  @Get('jobs/:id/verifications/latest') @RequirePermissions('system.db_backup')
  latest(@Param('id') id: string) { return this.svc.latest(id); }

  @Get('verification-runs/:runId') @RequirePermissions('system.db_backup')
  run(@Param('runId') runId: string) { return this.svc.getRun(runId); }
}
