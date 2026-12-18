import {
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  MaxLength,
  IsNumber,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { OrderSource, OrderStatus, PaymentStatus } from '@prisma/client';
import { CreateOrderDto } from './create-orders.dto';

// Admin manual order. Same fields (and therefore the same server-side
// validation and pricing) as a storefront order, plus: an optional link to an
// existing customer account, the sales channel the sale came from, and the
// initial order / payment state. Prices, totals, discounts and delivery
// charges are NOT accepted from the client — they are always recomputed by
// OrdersService.create(). Who created the order is taken from the verified
// admin JWT, never from this body. Platform rules (name required for
// WEBSITE/OTHER, URL normalisation) are enforced in normalizeOrderSource().
export class AdminCreateOrderDto extends CreateOrderDto {
  @IsOptional()
  @IsUUID()
  customerId?: string;

  @IsEnum(OrderSource)
  sourcePlatform!: OrderSource;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  sourceName?: string;

  @IsOptional()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(500)
  sourceUrl?: string;

  // Order numbering. AUTO (default): the number is generated from the order's shop sequence.
  // MANUAL: `manualOrderNumber` (an external/third-party number) is validated, checked for
  // duplicates and stored exactly as typed.
  @IsOptional()
  @IsIn(['AUTO', 'MANUAL'])
  orderNumberMode?: 'AUTO' | 'MANUAL';

  @IsOptional()
  @IsString()
  @MaxLength(64)
  manualOrderNumber?: string;

  // PENDING (default) or CONFIRMED only — enforced in the service.
  @IsOptional()
  @IsEnum(OrderStatus)
  initialStatus?: OrderStatus;

  // UNPAID (default), PARTIALLY_PAID or PAID — enforced in the service.
  @IsOptional()
  @IsEnum(PaymentStatus)
  paymentStatus?: PaymentStatus;

  // Exact amount received at creation. Required only for PARTIALLY_PAID;
  // the service checks it is strictly between zero and the computed order total.
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  paymentAmount?: number;
}
