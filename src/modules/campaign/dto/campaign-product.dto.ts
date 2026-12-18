import { IsString, IsNotEmpty, IsNumber, IsOptional, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class CampaignProductDto {
  @IsString()
  @IsNotEmpty()
  productId!: string;

  // Display-time price override for this product within the campaign —
  // never written back to ProductVariation.price/salePrice. Optional: a
  // product can participate in a campaign banner/listing without a special
  // price.
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  @IsOptional()
  campaignPrice?: number;

  // Configured planning/display figure only — see the safety note in
  // CampaignService. Never written to Inventory.quantity, and not
  // decremented by order placement.
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  @IsOptional()
  campaignStockLimit?: number;
}
