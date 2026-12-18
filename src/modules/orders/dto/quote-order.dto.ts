import {
  IsString, IsOptional, IsArray, ValidateNested, MaxLength, ArrayMinSize, ArrayMaxSize,
} from 'class-validator';
import { Type } from 'class-transformer';
import { OrderAddressInputDto, OrderItemInputDto } from './create-orders.dto';

// Checkout preview request. Carries only what the server needs to price an
// order itself (lines, zone, coupon code) — never any client-computed amount.
export class QuoteOrderDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => OrderItemInputDto)
  items!: OrderItemInputDto[];

  @ValidateNested()
  @Type(() => OrderAddressInputDto)
  address!: OrderAddressInputDto;

  @IsString()
  @IsOptional()
  deliveryZoneId?: string;

  @IsString()
  @IsOptional()
  @MaxLength(64)
  couponCode?: string;
}
