import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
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
import { isPresent, trimLower, trimString } from '../../../common/utils/dto-transforms';

// Store == Shop / Branch / Business Outlet (see schema.prisma's Store
// model comment). NOT a warehouse/inventory location. A Shop is a storefront
// identity: name/slug, description, logo, cover + banner images, SEO and
// contact details.
//
// Optional text / URL / email fields may be sent as "" to CLEAR them (the
// service stores NULL). `isPresent` skips validation for blank values only —
// previously a blank email was dropped by a transform, so a saved email could
// never be cleared.
export class CreateStoreDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  @Transform(trimString)
  name: string;

  // Public URL segment (/shops/<slug>). Optional on create (derived from the
  // name); on update only changed when explicitly sent.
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

  @ValidateIf(isPresent)
  @IsString()
  @MaxLength(1000)
  @Matches(IMAGE_URL_PATTERN, { message: IMAGE_URL_MESSAGE })
  coverImage?: string;

  @ValidateIf(isPresent)
  @IsString()
  @MaxLength(1000)
  @Matches(IMAGE_URL_PATTERN, { message: IMAGE_URL_MESSAGE })
  bannerImage?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  @ValidateIf(isPresent)
  @Transform(trimString)
  @IsEmail()
  @MaxLength(120)
  email?: string;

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

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
