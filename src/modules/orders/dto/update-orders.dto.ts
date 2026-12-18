import { IsString, IsOptional, IsEmail, MaxLength, MinLength, Matches } from 'class-validator';

// Only the customer-facing / shipping fields are editable after an order is
// placed. Status and payment status are changed through their own dedicated
// endpoints so transitions can be validated.
// P6: these fields previously had no length/format limits (unbounded text
// into the DB and onto invoices/emails); they now mirror CreateOrderDto.
export class UpdateOrderDto {
  @IsString()
  @IsOptional()
  @MinLength(1)
  @MaxLength(120)
  customerName?: string;

  @IsString()
  @IsOptional()
  @Matches(/^\+?[0-9][0-9\s-]{6,19}$/, { message: 'customerPhone must be a valid phone number' })
  customerPhone?: string;

  @IsEmail()
  @IsOptional()
  @MaxLength(200)
  customerEmail?: string;

  @IsString()
  @IsOptional()
  @MinLength(5, { message: 'shippingAddress is too short' })
  @MaxLength(500)
  shippingAddress?: string;
}
