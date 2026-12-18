import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import {
  HTTP_URL_PATTERN,
  IMAGE_URL_MESSAGE,
  IMAGE_URL_PATTERN,
  SLUG_MAX_LENGTH,
  SLUG_PATTERN,
} from '../../../common/utils/slug.util';
import {
  isPresent,
  toBooleanQuery,
  trimLower,
  trimString,
} from '../../../common/utils/dto-transforms';

// BRAND & SHOP ECOSYSTEM (Prompt 4.0). Optional text / URL fields may be sent
// as "" to CLEAR them (the service stores NULL); `isPresent` skips validation
// for blank values only.
export class CreateBrandDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  @Transform(trimString)
  name: string;

  // Public URL segment (/brands/<slug>). Optional on create (derived from the
  // name); on update it is only changed when explicitly sent.
  @ValidateIf(isPresent)
  @Transform(trimLower)
  @IsString()
  @MaxLength(SLUG_MAX_LENGTH)
  @Matches(SLUG_PATTERN, {
    message: 'Slug may only contain lowercase letters, numbers and single hyphens',
  })
  slug?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @ValidateIf(isPresent)
  @IsString()
  @MaxLength(1000)
  @Matches(IMAGE_URL_PATTERN, { message: IMAGE_URL_MESSAGE })
  logo?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  // ---- SEO / social -----------------------------------------------------
  @IsOptional()
  @IsString()
  @MaxLength(160)
  seoTitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(320)
  seoDescription?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  seoKeywords?: string[];

  @ValidateIf(isPresent)
  @IsString()
  @MaxLength(1000)
  @Matches(IMAGE_URL_PATTERN, { message: IMAGE_URL_MESSAGE })
  seoImage?: string;

  @ValidateIf(isPresent)
  @IsString()
  @MaxLength(500)
  @Matches(HTTP_URL_PATTERN, {
    message: 'Canonical URL must be an absolute http(s) URL',
  })
  canonicalUrl?: string;
}

export const BRAND_SORTS = ['name', 'newest', 'oldest', 'updated', 'products', 'shops'] as const;
export type BrandSort = (typeof BRAND_SORTS)[number];

/** Admin list / picker query (`GET /brands`). */
export class QueryBrandsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  // 200 = what the existing admin pickers already ask for; nothing larger.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Transform(trimString)
  search?: string;

  @IsOptional()
  @Transform(toBooleanQuery)
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsIn(BRAND_SORTS)
  sortBy?: BrandSort;

  // comma-separated brand ids — used to resolve the labels of already-selected
  // values in a picker without loading the whole list.
  @IsOptional()
  @IsString()
  @MaxLength(8000)
  ids?: string;

  // comma-separated shop ids — only brands carried by ALL of these shops
  // (the product form's "valid for every selected shop" rule).
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  storeIds?: string;
}

/** Public brand directory query (`GET /brands/public`). */
export class QueryPublicBrandsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  limit?: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Transform(trimString)
  search?: string;
}
