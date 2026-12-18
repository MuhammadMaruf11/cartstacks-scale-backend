import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';

// Shape only. `confirm` must be literally true: the admin pressed Confirm in the dialog.
export class StartBackupDto {
  @IsBoolean() confirm!: boolean;
}

export class BackupListQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}
