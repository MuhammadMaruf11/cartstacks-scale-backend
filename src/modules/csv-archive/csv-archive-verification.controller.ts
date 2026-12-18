import { Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CsvArchiveVerificationService } from './csv-archive.verification.service';

// PHASE 09CB. Same authorization as the archive itself: admin-tier account + the existing sensitive `orders.csv_archive` key on EVERY route
// (no new permission; Staff does not have it by default). Verification is read-only against the archive.
@ApiTags('Order CSV archive verification (09CB)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@Controller('csv-archive')
export class CsvArchiveVerificationController {
  constructor(private readonly svc: CsvArchiveVerificationService) {}

  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @Post('archives/:code/verifications') @HttpCode(202) @RequirePermissions('orders.csv_archive')
  start(@Param('code') code: string, @CurrentUser('id') actorId: string) { return this.svc.start(code, actorId); }

  @Get('archives/:code/verifications/latest') @RequirePermissions('orders.csv_archive')
  latest(@Param('code') code: string) { return this.svc.latest(code); }

  @Get('verification-runs/:runId') @RequirePermissions('orders.csv_archive')
  run(@Param('runId') runId: string) { return this.svc.getRun(runId); }
}
