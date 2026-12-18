import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEmail,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested, IsISO8601 } from 'class-validator';
import { OrderSource } from '@prisma/client';
import { UpdateOrderDto } from '../../dto/update-orders.dto';
import { MAX_BULK_ORDERS, MAX_LINE_QUANTITY, MAX_ORDER_LINES } from '../order-crud.util';

// PHASE 11EB - request bodies of the order CRUD APIs. Only the SHAPE is checked here (class-validator, with the global
// whitelist + forbidNonWhitelisted pipe, so unknown fields such as customerId / importSource / status are rejected);
// every business rule is enforced again in the service and in order-crud.util.ts.

const MONEY_MAX = 9_999_999_999.99; // DECIMAL(12,2)

/** Structured copy of the delivery address. shippingAddress stays the human-readable text. */
export class AddressSnapshotDto {
  @IsOptional() @IsString() @MaxLength(100) division?: string;
  @IsOptional() @IsString() @MaxLength(100) district?: string;
  @IsOptional() @IsString() @MaxLength(100) area?: string;
  @IsOptional() @IsString() @MaxLength(100) postcode?: string;
  @IsOptional() @IsString() @MaxLength(100) landmark?: string;
}

/** One line of a third-party order: the variation by id OR by SKU, at the unit price the source charged. */
export class ThirdPartyLineDto {
  @IsOptional()
  @IsUUID()
  productVariationId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sku?: string;

  @IsInt()
  @Min(1)
  @Max(MAX_LINE_QUANTITY)
  quantity!: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MONEY_MAX)
  unitPrice!: number;
}

export class CreateThirdPartyOrderDto {
  // Source platform channel; BIKUBUY is not accepted (that is a website order).
  @IsOptional()
  @IsEnum(OrderSource)
  sourcePlatform?: OrderSource;

  // Name of the external platform/site. Together with externalOrderId it is the de-duplication key (same rule as the CSV
  // importer, so one external order exists once however it came in).
  @IsString()
  @MaxLength(60)
  sourceName!: string;

  @IsOptional()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(500)
  sourceUrl?: string;

  @IsString()
  @MaxLength(120)
  externalOrderId!: string;

  @IsString()
  @MaxLength(120)
  customerName!: string;

  @IsString()
  @MaxLength(30)
  customerPhone!: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(200)
  customerEmail?: string;

  @IsString()
  @MinLength(5)
  @MaxLength(500)
  shippingAddress!: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => AddressSnapshotDto)
  shippingAddressSnapshot?: AddressSnapshotDto;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ORDER_LINES)
  @ValidateNested({ each: true })
  @Type(() => ThirdPartyLineDto)
  items!: ThirdPartyLineDto[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MONEY_MAX)
  discountAmount?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MONEY_MAX)
  deliveryCharge?: number;

  // 11EK: customer-paid platform fee charged by the source (part of the total).
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MONEY_MAX)
  platformFee?: number;

  // Optional cross-check: the total the source reports. The server computes the total itself and rejects a mismatch.
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MONEY_MAX)
  total?: number;

  // Payment method the customer used on the source platform (text, e.g. "bKash"). NOT a Bikubuy payment record.
  @IsOptional()
  @IsString()
  @MaxLength(40)
  paymentMethod?: string;

  // The source's own words; kept as text, never mapped onto Bikubuy status / payment status.
  @IsOptional()
  @IsString()
  @MaxLength(60)
  externalStatus?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  externalPaymentStatus?: string;
}

/** Bulk create: orders of ONE source, each processed in its own transaction. */
export class CreateThirdPartyOrdersBulkDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_BULK_ORDERS)
  @ValidateNested({ each: true })
  @Type(() => CreateThirdPartyOrderDto)
  orders!: CreateThirdPartyOrderDto[];
}

/**
 * Edit a third-party order. Identity (sourceName / importSource / externalOrderId), customer account link, status and
 * Bikubuy payment status are NOT editable here (status and payment status have their own endpoints).
 * `items`, `discountAmount`, `deliveryCharge` change the money of the order and need `orders.edit_pricing`.
 */
export class UpdateThirdPartyOrderDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(120) customerName?: string;
  @IsOptional() @IsString() @MaxLength(30) customerPhone?: string;
  @IsOptional() @IsEmail() @MaxLength(200) customerEmail?: string;
  @IsOptional() @IsString() @MinLength(5) @MaxLength(500) shippingAddress?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => AddressSnapshotDto)
  shippingAddressSnapshot?: AddressSnapshotDto;

  @IsOptional() @IsEnum(OrderSource) sourcePlatform?: OrderSource;

  @IsOptional()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(500)
  sourceUrl?: string;

  @IsOptional() @IsString() @MaxLength(40) paymentMethod?: string;
  @IsOptional() @IsString() @MaxLength(60) externalStatus?: string;
  @IsOptional() @IsString() @MaxLength(60) externalPaymentStatus?: string;

  // Replaces the whole item list (same shape as create).
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1, { message: 'An order must keep at least one item' })
  @ArrayMaxSize(MAX_ORDER_LINES)
  @ValidateNested({ each: true })
  @Type(() => ThirdPartyLineDto)
  items?: ThirdPartyLineDto[];

  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MONEY_MAX) discountAmount?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MONEY_MAX) deliveryCharge?: number;

  // Optional cross-check against the recomputed total (only meaningful together with a money change).
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MONEY_MAX) total?: number;

  // Optional lost-update guard: the `updatedAt` the editor was looking at. When it no longer matches the row (checked
  // under the row lock) the edit is refused with 409 instead of silently overwriting someone else's change.
  @IsOptional() @IsISO8601() expectedUpdatedAt?: string;
}

/** Website order details edit = the existing customer/address fields plus the structured address copy. */
export class UpdateWebsiteOrderDto extends UpdateOrderDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => AddressSnapshotDto)
  shippingAddressSnapshot?: AddressSnapshotDto;

  // 11EG: sales-platform info of a STAFF-ENTERED website order (a storefront checkout keeps its channel; the service
  // refuses it with a reason). Needs only orders.update, like the other detail fields. No stock, money or status effect.
  @IsOptional() @IsEnum(OrderSource) sourcePlatform?: OrderSource;
  @IsOptional() @IsString() @MaxLength(60) sourceName?: string;
  @IsOptional()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(500)
  sourceUrl?: string;
}
