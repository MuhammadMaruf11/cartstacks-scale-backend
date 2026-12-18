import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { BackupListQueryDto } from '../db-backup/dto/db-backup.dto';
import { DbRestoreRehearsalService } from './db-restore.service';

// PHASE 09DBA. A restore rehearsal executes a database backup (EVERYTHING: customers, credential hashes, orders) into a disposable scratch
// database. It is restricted to admin-tier accounts AND the dedicated `system.db_restore_rehearsal` permission on EVERY route.
// The permission is not granted to default Admin or Staff roles; Super Admin continues to receive it implicitly. Authorization is enforced here.
// The body can only name a backup (`backupId`), confirm, and say whether to keep the scratch database. There is no field for a database, URL,
// host, path or tool option: unknown fields are refused, and the destination is always created by the 09DA harness.
@ApiTags('Database restore rehearsal (09DBA)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@Controller('db-restore-rehearsals')
export class DbRestoreRehearsalController {
  constructor(private readonly svc: DbRestoreRehearsalService) {}

  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  @Get('health') @RequirePermissions('system.db_restore_rehearsal')
  health() { return this.svc.health(); }

  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  @Post() @HttpCode(202) @RequirePermissions('system.db_restore_rehearsal')
  start(@Body() body: unknown, @CurrentUser('id') actorId: string) { return this.svc.start(body, actorId); }

  @Get() @RequirePermissions('system.db_restore_rehearsal')
  list(@Query() q: BackupListQueryDto) { return this.svc.list(q.page, q.limit); }

  @Get(':runId') @RequirePermissions('system.db_restore_rehearsal')
  get(@Param('runId') runId: string) { return this.svc.get(runId); }

  // PHASE 09DBB — structural validation (schema, roles, ownership, ACL, extensions). Same Super Admin tier + the same permission; no new key.
  @Get(':runId/validation') @RequirePermissions('system.db_restore_rehearsal')
  latestValidation(@Param('runId') runId: string) { return this.svc.latestValidation(runId); }

  @Get(':runId/validations') @RequirePermissions('system.db_restore_rehearsal')
  listValidations(@Param('runId') runId: string) { return this.svc.listValidations(runId); }

  @Throttle({ default: { limit: 4, ttl: 60_000 } })
  @Post(':runId/validation') @HttpCode(200) @RequirePermissions('system.db_restore_rehearsal')
  validate(@Param('runId') runId: string, @Body() body: unknown, @CurrentUser('id') actorId: string) { return this.svc.validate(runId, body, actorId); }

  // PHASE 09DBC — data-integrity validation (row counts, integrity, Prisma migration history). Same Super Admin tier + the same permission; no new key.
  @Get(':runId/data-validation') @RequirePermissions('system.db_restore_rehearsal')
  latestDataValidation(@Param('runId') runId: string) { return this.svc.latestDataValidation(runId); }

  @Get(':runId/data-validations') @RequirePermissions('system.db_restore_rehearsal')
  listDataValidations(@Param('runId') runId: string) { return this.svc.listDataValidations(runId); }

  @Throttle({ default: { limit: 4, ttl: 60_000 } })
  @Post(':runId/data-validation') @HttpCode(200) @RequirePermissions('system.db_restore_rehearsal')
  dataValidate(@Param('runId') runId: string, @Body() body: unknown, @CurrentUser('id') actorId: string) { return this.svc.dataValidate(runId, body, actorId); }

  // PHASE 09DBD — application compatibility (isolated NestJS process) + the derived recovery-readiness report. Same Super Admin tier + the same permission; no new key.
  @Get(':runId/app-compat') @RequirePermissions('system.db_restore_rehearsal')
  latestCompat(@Param('runId') runId: string) { return this.svc.latestCompat(runId); }

  @Get(':runId/app-compats') @RequirePermissions('system.db_restore_rehearsal')
  listCompat(@Param('runId') runId: string) { return this.svc.listCompat(runId); }

  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  @Post(':runId/app-compat') @HttpCode(200) @RequirePermissions('system.db_restore_rehearsal')
  compatValidate(@Param('runId') runId: string, @Body() body: unknown, @CurrentUser('id') actorId: string) { return this.svc.compatValidate(runId, body, actorId); }

  @Get(':runId/recovery-report') @RequirePermissions('system.db_restore_rehearsal')
  recoveryReport(@Param('runId') runId: string) { return this.svc.recoveryReport(runId); }

  @Throttle({ default: { limit: 4, ttl: 60_000 } })
  @Post(':runId/cleanup') @HttpCode(200) @RequirePermissions('system.db_restore_rehearsal')
  cleanup(@Param('runId') runId: string, @Body() body: unknown, @CurrentUser('id') actorId: string) { return this.svc.cleanup(runId, body, actorId); }
}
