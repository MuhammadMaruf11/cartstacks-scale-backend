import { IsOptional, IsString, MaxLength, Matches } from 'class-validator';

export class CreatePermissionDto {
  // e.g. "reviews.moderate" — lowercase, dot-separated, no spaces. Kept
  // strict since this is the actual string every future @RequirePermissions()
  // check will compare against.
  @IsString()
  @MaxLength(100)
  @Matches(/^[a-z0-9]+(\.[a-z0-9_]+)+$/, {
    message: 'key must look like "module.action" (lowercase, dot-separated)',
  })
  key: string;

  @IsString()
  @MaxLength(60)
  module: string;

  @IsString()
  @MaxLength(60)
  resource: string;

  @IsString()
  @MaxLength(60)
  action: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string;
}
