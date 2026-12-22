import { Body, Controller, Get, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { UpdateFeaturesDto } from './dto/update-features.dto';
import { PlatformFeaturesService } from './platform-features.service';

@ApiTags('Platform features')
@Controller('platform/features')
export class PlatformFeaturesController {
  constructor(private readonly service: PlatformFeaturesService) {}

  /** Authenticated, read-only, booleans only (no management metadata). Any signed-in principal (admin, staff or customer). */
  @ApiBearerAuth()
  @Get('client')
  client() {
    return this.service.clientConfig();
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('platform.features.view')
  @ApiBearerAuth()
  @Get()
  describe() {
    return this.service.describe();
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('platform.features.manage')
  @ApiBearerAuth()
  @Patch()
  update(@Body() dto: UpdateFeaturesDto, @CurrentUser('id') actorId: string) {
    return this.service.update(dto, actorId ?? null);
  }
}
