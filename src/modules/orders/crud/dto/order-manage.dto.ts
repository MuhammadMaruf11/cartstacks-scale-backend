import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { OrderSource, OrderStatus, PaymentStatus } from '@prisma/client';
import { MAX_LINE_QUANTITY, MAX_ORDER_LINES } from '../order-crud.util';
import { AddressSnapshotDto } from './order-crud.dto';

// PHASE 11EK - request bodies of the UNIFIED order create / edit (POST /orders/manage, PATCH /orders/manage/:id).
// ONE shape for Website and third-party orders; only the shape is checked here (global whitelist + forbidNonWhitelisted pipe:
// status / paymentStatus / order number can not be sent to the EDIT - they have their own actions). Every business rule
// (platform rules, stock, payment, invoice, permissions) is enforced again in OrderManageService and the services it uses.

const MONEY_MAX = 9_999_999_999.99; // DECIMAL(12,2)

/**
 * One order line. The product is named by `productVariationId` (preferred) OR `sku`; a website order may also name
 * `productId` (+ variation) like the storefront does. `unitPrice` is optional on website orders (omitted = the catalogue /
 * original price) and required on third-party orders (the platform's own price).
 */
export class ManageLineDto {
  @IsOptional() @IsString() productId?: string;
  @IsOptional() @IsString() productVariationId?: string;
  @IsOptional() @IsString() @MaxLength(100) sku?: string;

  @IsInt()
  @Min(1)
  @Max(MAX_LINE_QUANTITY)
  @Type(() => Number)
  quantity!: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MONEY_MAX)
  @Type(() => Number)
  unitPrice?: number;
}

/** Fields shared by create and edit. */
class ManageOrderFields {
  // ---- platform
  @IsOptional() @IsEnum(OrderSource) sourcePlatform?: OrderSource;
  @IsOptional() @IsString() @MaxLength(80) sourceName?: string;
  @IsOptional()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(500)
  sourceUrl?: string;

  // ---- customer & delivery address
  @IsOptional() @IsString() @MinLength(1) @MaxLength(120) customerName?: string;
  @IsOptional() @IsString() @MaxLength(30) customerPhone?: string;
  @IsOptional() @IsEmail() @MaxLength(200) customerEmail?: string;
  @IsOptional() @IsString() @MinLength(5, { message: 'shippingAddress is too short' }) @MaxLength(500) shippingAddress?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => AddressSnapshotDto)
  shippingAddressSnapshot?: AddressSnapshotDto;

  // ---- money
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MONEY_MAX) @Type(() => Number) discountAmount?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MONEY_MAX) @Type(() => Number) deliveryCharge?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MONEY_MAX) @Type(() => Number) platformFee?: number;
  /** Optional cross-check of the total the caller expects (items - discount + delivery + platform fee). */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MONEY_MAX) @Type(() => Number) total?: number;

  // ---- delivery zone (website orders: the delivery charge is quoted from it unless deliveryCharge is given)
  @IsOptional() @IsString() deliveryZoneId?: string;

  // ---- payment method as TEXT (third-party: what the customer used on that platform)
  @IsOptional() @IsString() @MaxLength(40) paymentMethod?: string;

  // ---- third-party: the platform's own words, kept as text, never mapped onto Bikubuy status
  @IsOptional() @IsString() @MaxLength(60) externalStatus?: string;
  @IsOptional() @IsString() @MaxLength(60) externalPaymentStatus?: string;
}

export class ManageCreateOrderDto extends ManageOrderFields {
  // required for create (sourcePlatform: BIKUBUY = Website)
  @IsEnum(OrderSource) declare sourcePlatform: OrderSource;
  @IsString() @MinLength(1) @MaxLength(120) declare customerName: string;
  @IsString() @MaxLength(30) declare customerPhone: string;
  @IsString() @MinLength(5, { message: 'shippingAddress is too short' }) @MaxLength(500) declare shippingAddress: string;

  /** Third-party: the platform's order id. Optional - when blank Bikubuy generates a MANUAL-... id. Website: not allowed. */
  @IsOptional() @IsString() @MaxLength(120) externalOrderId?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ORDER_LINES)
  @ValidateNested({ each: true })
  @Type(() => ManageLineDto)
  items!: ManageLineDto[];

  // ---- website-only options (same meaning as the manual-order screen)
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsString() @MaxLength(64) couponCode?: string;
  @IsOptional() @IsUUID() storeId?: string;
  @IsOptional() @IsIn(['AUTO', 'MANUAL']) orderNumberMode?: 'AUTO' | 'MANUAL';
  @IsOptional() @IsString() @MaxLength(64) manualOrderNumber?: string;
  @IsOptional() @IsEnum(OrderStatus) initialStatus?: OrderStatus;
  @IsOptional() @IsEnum(PaymentStatus) initialPaymentStatus?: PaymentStatus;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Type(() => Number) paymentAmount?: number;
}

/**
 * Edit. Everything is optional: only what is sent AND really differs from the order is changed. Order status and payment
 * status are deliberately NOT part of this body (separate actions). `confirmConvertToWebsite` is the explicit confirmation a
 * third-party -> Website conversion needs.
 */
export class ManageUpdateOrderDto extends ManageOrderFields {
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1, { message: 'An order must keep at least one item' })
  @ArrayMaxSize(MAX_ORDER_LINES)
  @ValidateNested({ each: true })
  @Type(() => ManageLineDto)
  items?: ManageLineDto[];

  @IsOptional() @IsBoolean() confirmConvertToWebsite?: boolean;

  /** Lost-update guard: the `updatedAt` the form was loaded with; a newer row answers 409 instead of being overwritten. */
  @IsOptional() @IsISO8601() expectedUpdatedAt?: string;
}
