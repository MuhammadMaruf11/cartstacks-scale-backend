import { IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';

export class UpdateSuperAdminProfileDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name: string;

  @ValidateIf((_object, value) => value !== undefined && value !== null)
  @IsString()
  @MaxLength(40)
  phone?: string | null;

  @ValidateIf((_object, value) => value !== undefined && value !== null)
  @IsString()
  @MaxLength(500)
  address?: string | null;
}
