import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';

// Detailed validation (allowed characters, separators, monotonic next number) lives in
// order-number.util.ts so it is shared with the unit tests and cannot be bypassed.
export class UpdateOrderNumberingDto {
  @IsOptional()
  @IsString()
  @MaxLength(12)
  prefix?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1)
  separator?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(12)
  padding?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  nextValue?: number;
}
