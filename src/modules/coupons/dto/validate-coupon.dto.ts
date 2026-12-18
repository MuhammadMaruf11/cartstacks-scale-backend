import { IsString, IsNotEmpty, IsNumber, Min, MaxLength, IsOptional } from 'class-validator';
import { Type } from 'class-transformer';

export class ValidateCouponDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  code!: string;

  @IsNumber()
  @Min(0)
  @Type(() => Number)
  subtotal!: number;

  // Optional: when the checkout already knows the customer's phone, a
  // phone-bound coupon is rejected here too. Order creation still enforces it.
  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone?: string;
}
