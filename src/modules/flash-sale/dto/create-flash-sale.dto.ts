import { IsString, IsNotEmpty, IsEnum, IsNumber, Min, IsDateString, IsOptional, IsBoolean, IsArray } from 'class-validator';
import { Type } from 'class-transformer';
import { DiscountType } from '@prisma/client';

export class CreateFlashSaleDto {
  @IsString()
  @IsNotEmpty()
  title!: string;

  @IsEnum(DiscountType)
  discountType!: DiscountType;

  @IsNumber()
  @Min(0)
  @Type(() => Number)
  discountValue!: number;

  @IsDateString()
  startsAt!: string;

  @IsDateString()
  endsAt!: string;

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  // Ids of the products participating in this sale — the discount above is
  // computed against each one's own current price at read time (see
  // FlashSaleService), never written back to the product/variation itself.
  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  productIds?: string[];
}
