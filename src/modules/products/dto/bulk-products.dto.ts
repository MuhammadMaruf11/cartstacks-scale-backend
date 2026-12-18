import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { BULK_MAX_PRODUCTS } from '../../../common/utils/bulk.util';
import { UpdateProductFlagsDto } from './update-product-flags.dto';

class BulkProductIdsBase {
  // Explicit ids only (no "everything matching this filter"): the admin always
  // sees exactly which records are affected, and the batch is bounded.
  @IsArray()
  @ArrayMinSize(1, { message: 'Select at least one product' })
  @ArrayMaxSize(BULK_MAX_PRODUCTS, { message: `A bulk action can include at most ${BULK_MAX_PRODUCTS} products` })
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(64, { each: true })
  ids!: string[];

  // true = validate and report what WOULD happen, write nothing (the "review" step).
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}

export class BulkProductFlagsDto extends BulkProductIdsBase {
  // Same fields and same per-field permissions as the single-product flags route.
  @ValidateNested()
  @Type(() => UpdateProductFlagsDto)
  flags!: UpdateProductFlagsDto;
}

export class BulkProductCategoryDto extends BulkProductIdsBase {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  categoryId!: string;
}

// Permanent deletion. Same ids-only / dry-run contract as the other bulk actions.
export class BulkProductDeleteDto extends BulkProductIdsBase {}
