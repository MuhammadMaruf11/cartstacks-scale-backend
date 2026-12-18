import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, Min, ValidateNested } from 'class-validator';

// Shape only; the real validation (UUIDs, real dates, known status, XOR rules) is `validateSelection` on the server.
export class ArchiveSelectionDto {
  @IsIn(['SELECTED', 'FILTER']) mode!: 'SELECTED' | 'FILTER';
  @IsOptional() @IsArray() @ArrayMaxSize(1000) @IsString({ each: true }) orderIds?: string[];
  @IsOptional() @IsString() createdFrom?: string;
  @IsOptional() @IsString() createdTo?: string;
  @IsOptional() @IsString() status?: string;
}

export class PreviewArchiveDto {
  @ValidateNested() @Type(() => ArchiveSelectionDto) selection!: ArchiveSelectionDto;
}

export class CreateArchiveDto {
  @ValidateNested() @Type(() => ArchiveSelectionDto) selection!: ArchiveSelectionDto;
  /** the admin pressed Confirm in the dialog */
  @IsBoolean() confirm!: boolean;
  /** the order count shown in the preview the admin confirmed; a different current count is refused */
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) expectedOrders?: number;
}

export class ArchiveOrdersQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsString() search?: string;
  @IsOptional() @IsString() createdFrom?: string;
  @IsOptional() @IsString() createdTo?: string;
}

export class ArchiveListQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}
