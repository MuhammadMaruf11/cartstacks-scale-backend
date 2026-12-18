import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { toBooleanQuery, trimString } from '../../../common/utils/dto-transforms';

const toBool = ({ value }: { value: unknown }) =>
  value === true || value === 'true' || value === '1'
    ? true
    : value === false || value === 'false' || value === '0'
      ? false
      : value;

/** Replace-set body for Shop↔Category links (`PUT /stores/:id/categories`). */
export class SetStoreCategoriesDto {
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  categoryIds: string[];
}

/** Replace-set body for Shop↔Brand links (`PUT /stores/:id/brands`). */
export class SetStoreBrandsDto {
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  brandIds: string[];
}

/** Replace-set body from the Category / Brand side (`PUT /categories/:id/stores`). */
export class SetEntityStoresDto {
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  storeIds: string[];
}

/** Add/remove products of a Shop. */
export class StoreProductsDto {
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  productIds: string[];

  // When true, a product's category/brand that the Shop doesn't carry yet is
  // linked to the Shop automatically instead of rejecting the assignment.
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  autoAssociate?: boolean;
}

export const STORE_SORTS = ['manual', 'name', 'newest', 'oldest', 'updated', 'products'] as const;
export type StoreSort = (typeof STORE_SORTS)[number];

export class QueryStoresDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200)
  limit?: number;

  @IsOptional() @IsString() @MaxLength(120) @Transform(trimString)
  search?: string;

  // Raw-value transform: see toBooleanQuery (implicit conversion would turn
  // "false" into true before a plain @Transform ran).
  @IsOptional() @Transform(toBooleanQuery) @IsBoolean()
  isActive?: boolean;

  // Admin list only ('manual' = sortOrder then name, the previous default).
  @IsOptional() @IsIn(STORE_SORTS)
  sortBy?: StoreSort;

  // comma-separated shop ids: resolve the labels of already-selected values.
  @IsOptional() @IsString() @MaxLength(8000)
  ids?: string;
}

export class QueryStoreProductsDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit?: number;

  @IsOptional() @IsString()
  search?: string;
}

export class StoreCatalogOptionsDto {
  // comma-separated shop ids
  @IsString()
  storeIds: string;
}
