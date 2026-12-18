import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '@prisma/client';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RolesService } from './roles.service';
import { CreateRoleDto } from './dto/create-role.dto';
import { UpdateRoleDto } from './dto/update-role.dto';
import { CreatePermissionDto } from './dto/create-permission.dto';
import { UpdatePermissionDto } from './dto/update-permission.dto';
import { AssignUserRoleDto } from './dto/assign-user-role.dto';

// API DESIGN (section 24) — layered gate: @Roles() (class-level, coarse:
// "must be an authenticated admin/staff-tier account at all", using the
// existing enum-based mechanism untouched elsewhere in the codebase) plus
// @RequirePermissions() (per-route, granular: "and specifically holds this
// capability", the new database-driven mechanism from this phase). Neither
// alone is sufficient — see PermissionsGuard/RolesGuard, both registered
// globally in app.module.ts.
@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
@Controller('rbac')
export class RbacController {
  constructor(private readonly rolesService: RolesService) {}

  // Any authenticated admin/staff user can read their own resolved
  // roles/permissions — this is what the frontend's usePermissions() hook
  // and admin shell bootstrap call (section 25). No @RequirePermissions()
  // here on purpose: everyone needs to know their own permission set,
  // that's not itself a privileged operation.
  @Get('me')
  @Header('Cache-Control', 'no-store')
  getMyPermissions(@CurrentUser('id') userId: string) {
    return this.rolesService.getMyPermissions(userId);
  }

  @RequirePermissions('roles.view', 'roles.manage')
  @Get('roles')
  findAllRoles() {
    return this.rolesService.findAllRoles();
  }

  @RequirePermissions('roles.view', 'roles.manage')
  @Get('roles/:id')
  findOneRole(@Param('id') id: string) {
    return this.rolesService.findOneRole(id);
  }

  @RequirePermissions('roles.manage')
  @Post('roles')
  createRole(@Body() dto: CreateRoleDto, @CurrentUser('id') actorId: string) {
    return this.rolesService.createRole(dto, actorId);
  }

  @RequirePermissions('roles.manage')
  @Patch('roles/:id')
  updateRole(
    @Param('id') id: string,
    @Body() dto: UpdateRoleDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.rolesService.updateRole(id, dto, actorId);
  }

  @RequirePermissions('roles.manage')
  @Delete('roles/:id')
  removeRole(@Param('id') id: string, @CurrentUser('id') actorId: string) {
    return this.rolesService.removeRole(id, actorId);
  }

  @RequirePermissions('roles.view', 'roles.manage')
  @Get('permissions')
  findAllPermissions() {
    return this.rolesService.findAllPermissions();
  }

  @RequirePermissions('roles.manage')
  @Post('permissions')
  createPermission(
    @Body() dto: CreatePermissionDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.rolesService.createPermission(dto, actorId);
  }

  // PERMISSION LIFECYCLE (Product/Catalog phase, section B1) — update,
  // including activate/deactivate via `isActive`. No DELETE route is
  // exposed on purpose — see RolesService.updatePermission's comment.
  @RequirePermissions('roles.manage')
  @Patch('permissions/:id')
  updatePermission(
    @Param('id') id: string,
    @Body() dto: UpdatePermissionDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.rolesService.updatePermission(id, dto, actorId);
  }

  // Assignable from either the Roles screen or the Accounts/Users screen
  // (section 11), so either permission is accepted.
  @RequirePermissions('roles.manage', 'accounts.update')
  @Patch('users/:userId/role')
  setUserRole(
    @Param('userId') userId: string,
    @Body() dto: AssignUserRoleDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.rolesService.setUserRole(userId, dto.roleId, actorId);
  }
}
