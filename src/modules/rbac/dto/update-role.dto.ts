import { PartialType } from '@nestjs/mapped-types';
import { CreateRoleDto } from './create-role.dto';

// Same shape as create, all optional — including permissionIds, which when
// present *replaces* the role's full permission set (see RolesService.update).
export class UpdateRoleDto extends PartialType(CreateRoleDto) {}
