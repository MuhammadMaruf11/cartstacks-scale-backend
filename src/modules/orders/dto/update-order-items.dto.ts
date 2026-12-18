import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class UpdateOrderItemLineDto {
  @IsString()
  productId!: string;

  @IsOptional()
  @IsString()
  productVariationId?: string;

  @IsInt()
  @Min(1)
  @Max(10000)
  quantity!: number;

  // PHASE 11CC — optional unit-price override of this line. Needs the `orders.edit_pricing` permission; without it the
  // server keeps the price the line was sold at (existing lines) or prices new lines with the current rules.
  @IsOptional()
  @IsInt({ message: '$property must be a whole number (no fractional currency amounts)' })
  @Min(0)
  @Max(100000000)
  unitPrice?: number;
}

// Replaces the item list of a PENDING website/manual order. Prices, discounts, delivery and totals are NEVER
// accepted from the client: they are recomputed on the server (see OrdersService.updateItems).
export class UpdateOrderItemsDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'An order must keep at least one item' })
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => UpdateOrderItemLineDto)
  items!: UpdateOrderItemLineDto[];

  // Compute and return the new figures without saving anything (used by the "review changes" step).
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  // PHASE 11CC — pricing overrides (all need `orders.edit_pricing`). Omitted = recomputed by the server as before.
  @IsOptional()
  @IsInt({ message: '$property must be a whole number (no fractional currency amounts)' })
  @Min(0)
  @Max(100000000)
  discountAmount?: number;

  @IsOptional()
  @IsInt({ message: '$property must be a whole number (no fractional currency amounts)' })
  @Min(0)
  @Max(100000000)
  deliveryCharge?: number;

  // PHASE 11EK - customer-paid platform fee override (needs `orders.edit_pricing`). Omitted = the fee snapshotted at order time.
  @IsOptional()
  @IsInt({ message: '$property must be a whole number (no fractional currency amounts)' })
  @Min(0)
  @Max(100000000)
  platformFee?: number;

  // Move the order to another delivery zone; the charge is re-quoted for that zone unless deliveryCharge is given.
  @IsOptional()
  @IsString()
  deliveryZoneId?: string;
}
