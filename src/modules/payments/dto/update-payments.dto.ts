import { IsEnum, IsOptional, IsString, IsObject, MaxLength } from 'class-validator';
import { PaymentStatus } from '@prisma/client';

export class UpdatePaymentDto {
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
}
