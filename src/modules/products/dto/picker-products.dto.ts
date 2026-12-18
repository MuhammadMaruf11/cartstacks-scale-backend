import { IsIn, IsNumberString, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

// Lightweight, server-side product search used by the admin product picker
// (homepage sections, flash sale, campaigns, shops ...). Deliberately a separate,
// small contract from QueryProductsDto: it returns only what a picker row needs.
export class PickerProductsDto {
  @IsString()
  @MaxLength(100)
  @IsOptional()
  search?: string;

  @IsUUID()
  @IsOptional()
  categoryId?: string;

  @IsUUID()
  @IsOptional()
  brandId?: string;

  // 'active' = active AND published (visible on the storefront); 'hidden' = everything else.
  @IsIn(['active', 'hidden'])
  @IsOptional()
  status?: 'active' | 'hidden';

  @IsIn(['in_stock', 'out_of_stock'])
  @IsOptional()
  stockStatus?: 'in_stock' | 'out_of_stock';

  @IsIn(['newest', 'oldest', 'name_asc', 'name_desc', 'updated_desc'])
  @IsOptional()
  sortBy?: 'newest' | 'oldest' | 'name_asc' | 'name_desc' | 'updated_desc';

  // Comma-separated ids (max 100): hydrates already-selected products, in the order given.
  @IsString()
  @MaxLength(4000)
  @IsOptional()
  ids?: string;

  @IsNumberString()
  @IsOptional()
  page?: string;

  @IsNumberString()
  @IsOptional()
  limit?: string;
}
