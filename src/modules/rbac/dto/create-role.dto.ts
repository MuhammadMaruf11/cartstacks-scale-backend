import { IsArray, IsBoolean, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class CreateRoleDto {
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  // Permission IDs (not keys) — the picker UI works off whatever
  // RbacPermission rows currently exist, keyed by id.
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  permissionIds?: string[];
}
