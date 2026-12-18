import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { STAGES } from '../incomplete-checkout.policy';

export class TrackCheckoutLineDto {
  @IsString()
  @MaxLength(64)
  productId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  productVariationId?: string;

  @IsInt()
  @Min(1)
  @Max(999)
  quantity!: number;
}

// What the storefront tells the server about a checkout the customer has started. Deliberately NO amounts (the server
// prices everything itself), NO name, NO address, NO payment data of any kind.
export class TrackCheckoutDto {
  // the same value the storefront later sends as the order's idempotencyKey (16-100 URL-safe characters)
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{16,100}$/, { message: 'attemptKey must be 16-100 URL-safe characters' })
  attemptKey!: string;

  @IsIn([...STAGES])
  stage!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => TrackCheckoutLineDto)
  items!: TrackCheckoutLineDto[];

  // Guest contact, only when the customer typed it. Validated leniently here (a half-typed address must not be a 400);
  // the service normalises it and ignores anything that is not a real e-mail / phone. Ignored for signed-in customers.
  @IsOptional()
  @IsString()
  @MaxLength(254)
  contactEmail?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  contactPhone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  deliveryZoneId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  couponCode?: string;
}

export class CheckoutRecoveryTokenDto {
  @IsString()
  @MaxLength(100)
  token!: string;
}
