import { IsEnum, IsInt, Min, IsOptional, IsString } from 'class-validator';
import { Type } from 'class-transformer';
import { StockMovementType } from '@prisma/client';

export class AdjustStockDto {
  @IsEnum(StockMovementType)
  type!: StockMovementType;

  // For IN / OUT / RETURN this is the quantity moved (always positive).
  // For ADJUSTMENT this is the new absolute quantity on hand.
  @IsInt()
  @Min(0)
  @Type(() => Number)
  quantity!: number;

  @IsString()
  @IsOptional()
  reason?: string;

  @IsString()
  @IsOptional()
  refOrderId?: string;
}
