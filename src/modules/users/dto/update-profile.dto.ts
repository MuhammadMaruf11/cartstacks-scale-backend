import { IsEmail, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';

export class UpdateProfileDto {
  @IsString()
  @MinLength(2)
  @IsOptional()
  name?: string;

  @IsEmail()
  @IsOptional()
  email?: string;

  @IsString()
  @IsOptional()
  phone?: string;

  // Saved shipping address (street / house / road details) — used to prefill checkout next time.
  @IsString()
  @IsOptional()
  address?: string;

  // MINI PHASE 12: saved Bangladesh Division / District / Thana. Omitted = leave what is stored untouched;
  // null = clear; a string = set. The chain is validated against the server-side dataset (UsersService.updateProfile).
  @ValidateIf((_o, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(120)
  addressDivisionId?: string | null;

  @ValidateIf((_o, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(120)
  addressDistrictId?: string | null;

  @ValidateIf((_o, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(120)
  addressThanaId?: string | null;
}
