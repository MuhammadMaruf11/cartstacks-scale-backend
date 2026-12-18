import { PartialType, OmitType } from '@nestjs/mapped-types';
import { CreatePermissionDto } from './create-permission.dto';
import { IsBoolean, IsOptional } from 'class-validator';

// PERMISSION LIFECYCLE (Product/Catalog phase, section B1) — `key` is
// deliberately excluded from what can be updated: it's the stable string
// every @RequirePermissions()/hasPermission() check compares against
// throughout the codebase, so letting it be edited after creation would
// silently break every existing check referencing the old key. Renaming a
// permission's *description*/module/resource/action grouping is fine and
// supported; isActive is how a permission is retired (see RolesService —
// hard deletion is intentionally not exposed at all, to avoid silently
// breaking existing role-permission links).
export class UpdatePermissionDto extends PartialType(
  OmitType(CreatePermissionDto, ['key'] as const),
) {
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
