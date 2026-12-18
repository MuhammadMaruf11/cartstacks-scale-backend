import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsISO8601, Max, MaxLength, Min } from 'class-validator';

export class CreatePackageDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @ArrayUnique() @IsString({ each: true }) @MaxLength(64, { each: true }) orderIds!: string[];
  /** true = export AND remove source items after verification; false = export only (nothing is removed) */
  @IsBoolean() offload!: boolean;
}
export class RestoreDto {
  /** omit for a full-package restore */
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @ArrayUnique() @IsString({ each: true }) @MaxLength(64, { each: true }) orderIds?: string[];
}
export class OffloadSettingsDto {
  @IsBoolean() enabled!: boolean;
  @Type(() => Number) @IsInt() @Min(30) @Max(3650) minAgeDays!: number;
  @Type(() => Number) @IsInt() @Min(1) @Max(500) batchSize!: number;
}
class PagedDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}
export class PackagesQueryDto extends PagedDto {
  @IsOptional() @IsIn(['BUILDING', 'FAILED', 'EXPORTED', 'PARTIALLY_OFFLOADED', 'OFFLOADED', 'PARTIALLY_RESTORED', 'RESTORED']) status?: string;
  @IsOptional() @IsString() @MaxLength(60) search?: string;
}
export class SelectableOrdersQueryDto extends PagedDto {
  @IsOptional() @IsIn(['COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY', 'PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED']) status?: string;
  @IsOptional() @IsString() @MaxLength(60) search?: string;
  /** only orders created before this date (YYYY-MM-DD) */
  @IsOptional() @IsISO8601({ strict: true }) olderThan?: string;
}
export class DownloadQueryDto {
  @IsOptional() @IsIn(['zip', 'csv']) format?: 'zip' | 'csv';
  @IsOptional() @IsIn(['orders', 'items', 'payments']) file?: 'orders' | 'items' | 'payments';
}
