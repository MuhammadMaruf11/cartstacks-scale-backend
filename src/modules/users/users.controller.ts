import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { UsersService } from './users.service';
import { CreateUserDto } from './dto/create-users.dto';
import { UpdateUserDto } from './dto/update-users.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { UpdateSuperAdminProfileDto } from './dto/update-super-admin-profile.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';

@ApiTags('Users')
@ApiBearerAuth()
@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Roles(Role.SUPER_ADMIN)
  @RequirePermissions('accounts.create')
  @Post()
  create(@Body() dto: CreateUserDto, @CurrentUser('id') actorId: string) {
    return this.usersService.create(dto, actorId ?? null);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('accounts.view')
  @Get()
  findAll(
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('search') search?: string,
  ) {
    return this.usersService.findAll({ page, limit, search });
  }

  @Get('me')
  @Header('Cache-Control', 'no-store')
  me(@CurrentUser('id') userId: string) {
    return this.usersService.findOne(userId);
  }

  // Self-service profile update — the customer account page and any admin's
  // own profile use this. Deliberately separate from PATCH /users/:id below,
  // which is admin-only and can touch role/isActive.
  @Patch('me')
  updateOwnProfile(
    @CurrentUser('id') userId: string,
    @Body() dto: UpdateProfileDto,
  ) {
    return this.usersService.updateOwnProfile(userId, dto);
  }

  // MINI PHASE 00E1: upload / replace the signed-in customer's own profile image (multipart field "file").
  // Authenticated by the global JwtAuthGuard (no @Public), customers only, and there is no :id - the target is always the
  // token's own user. Size/format rules are the Media Center's (checked again on the real bytes in the service).
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF, Role.CUSTOMER)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    }),
  )
  @Post('me/image')
  uploadOwnImage(
    @CurrentUser('id') userId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.usersService.setOwnProfileImage(userId, file);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF, Role.CUSTOMER)
  @Delete('me/image')
  removeOwnImage(@CurrentUser('id') userId: string) {
    return this.usersService.removeOwnProfileImage(userId);
  }

  @Patch('me/password')
  changeOwnPassword(
    @CurrentUser('id') userId: string,
    @Body() dto: ChangePasswordDto,
  ) {
    return this.usersService.changePassword(userId, dto);
  }

  // Dedicated self-service routes keep Super Admin profile edits independent
  // of account-management permissions and never accept a target user id.
  @Roles(Role.SUPER_ADMIN)
  @Header('Cache-Control', 'no-store')
  @Get('super-admin/me')
  getSuperAdminProfile(@CurrentUser('id') userId: string) {
    return this.usersService.getSuperAdminProfile(userId);
  }

  @Roles(Role.SUPER_ADMIN)
  @Patch('super-admin/me')
  updateSuperAdminProfile(
    @CurrentUser('id') userId: string,
    @Body() dto: UpdateSuperAdminProfileDto,
  ) {
    return this.usersService.updateSuperAdminProfile(userId, dto);
  }

  @Roles(Role.SUPER_ADMIN)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    }),
  )
  @Post('super-admin/me/image')
  uploadSuperAdminImage(
    @CurrentUser('id') userId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.usersService.setSuperAdminProfileImage(userId, file);
  }

  @Roles(Role.SUPER_ADMIN)
  @Delete('super-admin/me/image')
  removeSuperAdminImage(@CurrentUser('id') userId: string) {
    return this.usersService.removeSuperAdminProfileImage(userId);
  }

  @Roles(Role.SUPER_ADMIN)
  @Patch('super-admin/me/password')
  changeSuperAdminPassword(
    @CurrentUser('id') userId: string,
    @Body() dto: ChangePasswordDto,
  ) {
    return this.usersService.changePassword(userId, dto);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('accounts.view')
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.usersService.findOne(id);
  }

  @Roles(Role.SUPER_ADMIN)
  @RequirePermissions('accounts.update')
  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateUserDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.usersService.update(id, dto, actorId ?? null);
  }

  @Roles(Role.SUPER_ADMIN)
  @RequirePermissions('accounts.delete')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.usersService.remove(id, actorId ?? null);
  }
}
