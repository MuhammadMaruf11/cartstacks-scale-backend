import { IsString, MaxLength, MinLength } from 'class-validator';

export class UpdatePaymentMethodDto {
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  paymentMethod!: string;
}
