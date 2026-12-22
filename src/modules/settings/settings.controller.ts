import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { SettingsService } from './settings.service';
import { UpsertSettingDto } from './dto/create-settings.dto';
import { UpdateSettingDto } from './dto/update-settings.dto';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '@prisma/client';
import { getSeller } from '../../config/seller.config';
import { CurrentUser } from '../../common/decorators/current-user.decorator';

@ApiTags('Settings')
@Controller('settings')
export class SettingsController {
  constructor(private readonly service: SettingsService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Post()
  upsert(@Body() dto: UpsertSettingDto, @CurrentUser('role') role: string, @CurrentUser('id') actorId: string) {
    return this.service.upsert(dto, role, actorId ?? null);
  }

  // Safe for the public storefront — only ever serves the small allowlist of
  // non-sensitive keys (see settings.service.ts). Declared before ':key' so
  // it isn't swallowed by that route.
  // Seller / contact block shared by the storefront footer and invoices
  // (environment-backed; see config/seller.config.ts). Public information, no
  // secrets. Literal path, declared before 'public/:key'.
  @Public()
  @Get('public/seller')
  getSeller() {
    return getSeller();
  }

  @Public()
  @Get('public/:key')
  findPublicByKey(@Param('key') key: string) {
    return this.service.findPublicByKey(key);
  }

  // Admin-only: this can return settings that hold real credentials
  // (payment gateway keys, tracking secrets), so it must never be public.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Get()
  findAll() {
    return this.service.findAll();
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Get(':key')
  findByKey(@Param('key') key: string) {
    return this.service.findByKey(key);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Patch(':key')
  update(
    @Param('key') key: string,
    @Body() dto: UpdateSettingDto,
    @CurrentUser('role') role: string,
    @CurrentUser('id') actorId: string,
  ) {
    return this.service.update(key, dto, role, actorId ?? null);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiBearerAuth()
  @Delete(':key')
  remove(@Param('key') key: string, @CurrentUser('role') role: string, @CurrentUser('id') actorId: string) {
    return this.service.remove(key, role, actorId ?? null);
  }
}
