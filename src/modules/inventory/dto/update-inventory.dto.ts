import { IsInt, Min, IsOptional } from 'class-validator';
import { Type } from 'class-transformer';

export class UpdateInventoryDto {
  @IsInt()
  @Min(0)
  @IsOptional()
  @Type(() => Number)
  lowStockThreshold?: number;
}
