import { ArrayMaxSize, ArrayMinSize, IsArray, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { GENERATE_MAX_ORDERS } from '../invoice-generate.util';

export class GenerateInvoicesDto {
  /** ids of the orders to invoice (at most 50 per request; duplicates are ignored) */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(GENERATE_MAX_ORDERS)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(64, { each: true })
  orderIds!: string[];
}
