import { IsString, IsNotEmpty, IsNumber, Min, IsOptional, IsEnum, IsObject, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { Type } from 'class-transformer';
import { PaymentStatus } from '@prisma/client';

export class CreatePaymentDto {
  @IsString()
  @IsNotEmpty()
  orderId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  gateway!: string;

  // P6.1: at most 2 decimals (BDT paisa) — the DB column is DECIMAL(12,2).
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  amount!: number;

  @IsEnum(PaymentStatus)
  @IsOptional()
  status?: PaymentStatus;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  txnId?: string;

  @IsObject()
  @IsOptional()
  rawResponse?: Record<string, unknown>;

  // ACCOUNTING (Phase 3)
  // Why the money was recorded. REQUIRED for a refund, optional otherwise.
  @ValidateIf((o) => o.status === PaymentStatus.REFUNDED || o.reason !== undefined)
  @IsString()
  @IsNotEmpty({ message: 'A reason is required for a refund' })
  @MaxLength(500)
  reason?: string;

  // Client retry key (e.g. a UUID generated when the form opens). REQUIRED for a
  // refund so a double click / network retry can never record it twice; a replay
  // with the same key returns the original row.
  @ValidateIf((o) => o.status === PaymentStatus.REFUNDED || o.idempotencyKey !== undefined)
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  idempotencyKey?: string;

  // Refund only: the part of `amount` that is the customer-paid platform fee
  // (0 = keep the fee). Required by the MANUAL fee policy on orders that carry a
  // fee; derived/forced by RETAIN_FEE / REFUND_FEE (see refund-allocation.util.ts).
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  @IsOptional()
  platformFeeAmount?: number;
}
