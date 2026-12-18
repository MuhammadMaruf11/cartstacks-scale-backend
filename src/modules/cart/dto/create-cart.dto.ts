import { IsString, IsNotEmpty, IsOptional, IsInt, Min, Max, Matches } from 'class-validator';
import { Type } from 'class-transformer';

// CART-BACKEND-VALIDATION FIX (see emergency audit, Part 12): quantity was
// previously bounded only below (`@Min(1)`) — nothing stopped an arbitrary
// or mistaken huge value from being accepted here. 999 is a generous but
// finite ecommerce-reasonable ceiling; real stock is still checked
// separately in CartService.addItem, and checkout/order creation remains
// the final authoritative stock gate regardless (see OrdersService).
const MAX_REASONABLE_QUANTITY = 999;

export class AddCartItemDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/^[A-Za-z0-9_-]{16,64}$/, { message: 'sessionId must be 16-64 URL-safe characters' })
  sessionId!: string;

  @IsString()
  @IsNotEmpty()
  productId!: string;

  @IsString()
  @IsOptional()
  productVariationId?: string;

  @IsInt()
  @Min(1)
  @Max(MAX_REASONABLE_QUANTITY)
  @IsOptional()
  @Type(() => Number)
  quantity?: number;
}
