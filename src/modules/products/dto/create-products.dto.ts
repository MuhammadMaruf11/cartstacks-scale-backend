/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-unsafe-return */
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  Matches,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { HTTP_URL_PATTERN } from '../../../common/utils/slug.util';
import {
  Type,
  Transform,
  plainToInstance,
  TransformFnParams,
} from 'class-transformer';
import { DiscountType } from '@prisma/client';
import { IsWholePrice } from '../../../common/validators/is-whole-price.validator';
import { IsVideoUrl } from '../../../common/validators/is-video-url.validator';
import { transformStrictNumber } from '../../../common/utils/strict-number-input.util';

// 1. Helper Transformer for Booleans (FormData strings -> Boolean)
//
// IMPORTANT: the global ValidationPipe uses `transformOptions.enableImplicitConversion: true`
// (see main.ts). class-transformer's implicit conversion coerces string values on
// properties typed `boolean` using the native `Boolean(...)` cast, and in JS ANY
// non-empty string (including "false" and "0") is truthy. Depending on decorator
// evaluation order that native coercion can run on the raw request value before/around
// this custom transform, silently turning "false"/"0" into `true`.
//
// Fix: read the *raw* untouched value straight off the source object (`obj[key]`)
// instead of trusting `value`, which may already have been implicitly coerced.
// `obj` is always the original plain request body for this transform call, so this
// is safe regardless of pipeline ordering.
export const transformBoolean = ({ value, key, obj }: TransformFnParams) => {
  const raw = obj && key !== undefined && key in obj ? obj[key] : value;

  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  if (raw === true || raw === 'true' || raw === 1 || raw === '1') {
    return true;
  }
  if (raw === false || raw === 'false' || raw === 0 || raw === '0') {
    return false;
  }

  return raw;
};

// 2. Helper Transformer for Numbers (FormData strings -> Number)
export const transformNumber = ({ value }: TransformFnParams) => {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const num = Number(value);
  return isNaN(num) ? value : num;
};

// 3. Helper Transformer for JSON Arrays or JSON Objects (FormData sends
// nested structures like `variations`/`seo` as a single JSON-stringified
// field).
//
// This must do BOTH the JSON.parse AND the plainToInstance(TargetDto, item)
// construction itself, in one step — it is not enough to parse the string
// and let the property's own `@ValidateNested` + `@Type(() => Dto)` handle
// instantiation afterward. When a property has a custom `@Transform`,
// class-transformer treats that transform's return value as final for the
// property and does NOT also run its own `@Type()`-driven structural
// transform on top of it. Skipping the manual plainToInstance here (as a
// previous change tried) left each array element as a *plain object*
// instead of a genuine `VariationDto`/`SeoDto` instance. class-validator's
// `whitelist`/`forbidNonWhitelisted` check looks up which properties are
// "known" via the value's actual runtime constructor — a plain object's
// constructor is `Object`, which has no registered validators — so every
// property on it was reported as unknown ("property id should not exist",
// "property price should not exist", etc.), and the whole
// create/update request was rejected before ever reaching the service.
//
// Constructing the instance here directly is what makes whitelist actually
// recognize the object as a `VariationDto`/`SeoDto` and validate/keep its
// real, decorated properties.
export const transformJson = (TargetDto?: any) => {
  return ({ value }: TransformFnParams) => {
    let parsed = value;
    if (typeof value === 'string') {
      try {
        parsed = JSON.parse(value);
      } catch {
        return value;
      }
    }

    if (TargetDto && Array.isArray(parsed)) {
      return parsed.map((item) => plainToInstance(TargetDto, item));
    }
    if (TargetDto && typeof parsed === 'object' && parsed !== null) {
      return plainToInstance(TargetDto, parsed);
    }

    return parsed;
  };
};

// 4. Helper Transformer for FormData array fields that can be sent as
// repeated entries under the same field name (e.g. `gallery`, appended once
// per image — see ProductFormComp.tsx / FilesMediaTab.tsx on the frontend).
//
// multer/busboy only turns a repeated multipart field into a real array once
// it appears 2+ times: with 0 occurrences the key is simply absent, and with
// exactly 1 occurrence `req.body[fieldname]` is left as a bare scalar rather
// than a one-item array. That scalar then fails `@IsArray()` (and, with a
// global ValidationPipe using `whitelist: true` / `transform: true`, causes
// the entire request to be rejected) even though 0, 2, 3, ... 10 images all
// validate fine. This normalizes every case to a real array before
// `@IsArray()` runs: 0 images -> [], 1 image -> [image], N images -> as-is.
export const transformToArray = ({ value }: TransformFnParams) => {
  if (value === undefined || value === null || value === '') {
    return [];
  }
  return Array.isArray(value) ? value : [value];
};

export class VariationAttributeValueDto {
  @IsString()
  attributeId!: string;

  @IsOptional()
  @IsString()
  optionId?: string;

  // number | string | { value, unit } — attribute-type specific
  @IsOptional()
  value?: unknown;
}

// An attribute the product uses. Variation attributes carry no value here
// (their values live on each variation); specification attributes carry
// `optionIds` (option-based) or `value` (everything else).
export class ProductAttributeInputDto {
  @IsString()
  attributeId!: string;

  @IsOptional()
  @Transform(transformNumber)
  @IsNumber()
  sortOrder?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  optionIds?: string[];

  @IsOptional()
  value?: unknown;
}

export class VariationDto {
  @IsOptional()
  @IsString()
  id?: string;

  @IsOptional()
  @IsString()
  sku?: string;

  // MP07: whole numbers only - a decimal is rejected, never rounded.
  // MINI PHASE 00D: transformStrictNumber, not transformNumber - Number() would turn "  ", true, [] or "0x10" into valid amounts
  // before IsWholePrice could reject them.
  @Transform(transformStrictNumber)
  @IsWholePrice()
  price!: number;

  @Transform(transformStrictNumber)
  @IsOptional()
  @IsWholePrice()
  purchasePrice?: number;

  @IsOptional()
  @IsEnum(DiscountType)
  discountType?: DiscountType = DiscountType.NONE;

  @Transform(transformStrictNumber)
  @IsOptional()
  @IsNumber()
  @Min(0)
  discountValue?: number = 0;

  @Transform(transformStrictNumber)
  @IsOptional()
  @IsWholePrice()
  salePrice?: number;

  // MINI PHASE 00B - optional MANUAL final price (whole, >= 0). Absent = the server calculates it from price + discount.
  @Transform(transformStrictNumber)
  @IsOptional()
  @IsWholePrice()
  finalPriceOverride?: number;

  @Transform(transformNumber)
  @IsNumber()
  @Min(0, { message: 'Stock must be positive' })
  stock!: number;

  // DYNAMIC ATTRIBUTE ENGINE — this variation's value for each of the
  // product's VARIATION attributes (replaces the removed colorId/sizeId/
  // unitId). Option-based attributes send `optionId`; free-value attributes
  // (text/number/decimal/measurement) send `value`. Validated in depth by
  // ProductAttributesService.plan().
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VariationAttributeValueDto)
  attributeValues?: VariationAttributeValueDto[];

  @Transform(transformNumber)
  @IsOptional()
  @IsNumber()
  weight?: number;

  @IsOptional()
  image?: any;
}

export class SeoDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  metaTitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  metaDescription?: string;

  @Transform(transformToArray)
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  metaTags?: string[] = [];

  @IsOptional()
  metaImage?: any;

  // Optional canonical override (absolute http(s) URL); '' clears it.
  @ValidateIf((_o, v) => v !== undefined && v !== null && v !== '')
  @IsString()
  @MaxLength(500)
  @Matches(HTTP_URL_PATTERN, { message: 'Canonical URL must be an absolute http(s) URL' })
  canonicalUrl?: string;
}

export class CreateProductDto {
  @IsString()
  name!: string;

  @IsString()
  slug!: string;

  @IsOptional()
  @IsString()
  sku?: string;

  // UNLIMITED CATEGORY TREE (Prompt 3.3): the ONE category node the product
  // belongs to — any depth. Ancestors/descendants come from the tree.
  @IsOptional()
  @IsString()
  categoryId?: string;

  @IsOptional()
  @IsString()
  sizeChartId?: string;

  // PRODUCT & CATALOG PHASE, section C3 — brand is a single relation (see
  // Product.brandId in schema.prisma); stores is many-to-many (a product
  // can be sold through more than one shop/branch — see the ProductStore
  // join table's comment), submitted as repeated form fields the same way
  // `gallery`/`metaTags` already are, hence the same transformToArray
  // normalization.
  @IsOptional()
  @IsString()
  brandId?: string;

  // PHASE 11A: no `= []` initializer. UpdateProductDto (PartialType) inherits
  // property initializers, so a default here made an update that OMITTED
  // `storeIds` look like "clear every shop". Now: omitted = untouched,
  // '' (a single empty field, see transformToArray) or [] = explicitly clear.
  @Transform(transformToArray)
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  storeIds?: string[];

  @IsOptional()
  @IsString()
  shortDescription?: string;

  @IsOptional()
  @IsString()
  longDescription?: string;

  // Boolean Transformations
  @Transform(transformBoolean)
  @IsOptional()
  @IsBoolean()
  hasWarranty?: boolean = false;

  @Transform(transformNumber)
  @IsOptional()
  @IsNumber()
  @Min(1)
  warrantyMonths?: number;

  @Transform(transformBoolean)
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  // DRAFT / PUBLISHED (section C1) — optional; ProductsService.create()
  // defaults to published (true) when omitted, matching isActive's own
  // "on unless told otherwise" default and today's existing admin muscle
  // memory (a newly created product has always been immediately live).
  @Transform(transformBoolean)
  @IsOptional()
  @IsBoolean()
  isPublished?: boolean;

  @Transform(transformBoolean)
  @IsOptional()
  @IsBoolean()
  isNew?: boolean;

  @Transform(transformBoolean)
  @IsOptional()
  @IsBoolean()
  isFeatured?: boolean;

  @Transform(transformBoolean)
  @IsOptional()
  @IsBoolean()
  isBestSelling?: boolean;

  // JSON Array Transformation for Variations
  @Transform(transformJson(VariationDto))
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VariationDto)
  variations?: VariationDto[] = [];

  // DYNAMIC ATTRIBUTE ENGINE — the complete list of attributes the product
  // uses (JSON string in multipart bodies). OMITTED => attribute data is left
  // untouched; present (even `[]`) => it replaces the product's selection.
  @Transform(transformJson(ProductAttributeInputDto))
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProductAttributeInputDto)
  attributes?: ProductAttributeInputDto[];

  // Parallel to the `variationImages` files: for each file actually
  // uploaded (a variation may have no new image at all), this holds the
  // index into `variations` it belongs to. Without this, the backend has
  // no reliable way to know which variation a given uploaded file is for
  // whenever some variations keep their existing image (no new file) and
  // others don't — see ProductFormComp.tsx and ProductsService.
  @Transform(transformJson())
  @IsOptional()
  @IsArray()
  variationImageIndexes?: number[];

  @IsOptional()
  thumbnail?: any;

  @Transform(transformToArray)
  @IsOptional()
  @IsArray()
  gallery?: any[] = [];

  // Final gallery order as JSON: [{"u": "<url>"} | {"f": <uploaded file index>}, …].
  // See ProductsService.resolveGallery().
  @IsOptional()
  @IsString()
  galleryOrder?: string;

  // PRODUCT VIDEO (Prompt 5–6): "" clears a saved video (stored as NULL), so
  // URL validation only runs for a non-blank value. Only http(s) is accepted —
  // the storefront embeds/links this URL.
  @ValidateIf((_o, v) => v !== undefined && v !== null && v !== '')
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true }, { message: 'Must be a valid http(s) URL' })
  // PHASE 02: no credentials; a YouTube-host link must name a real video id; max 2048 chars.
  @IsVideoUrl()
  videoUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  metaTitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  metaDescription?: string;

  @Transform(transformToArray)
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  metaTags?: string[];

  // Optional canonical override (absolute http(s) URL); '' clears it.
  @ValidateIf((_o, v) => v !== undefined && v !== null && v !== '')
  @IsString()
  @MaxLength(500)
  @Matches(HTTP_URL_PATTERN, { message: 'Canonical URL must be an absolute http(s) URL' })
  canonicalUrl?: string;

  // SEO / Open Graph image: a file (multipart field `metaImage`), or here a
  // URL string to keep ('' = clear). See ProductsService.resolveMetaImage().
  @IsOptional()
  metaImage?: any;

  // JSON Object Transformation for SEO
  @Transform(transformJson(SeoDto))
  @IsOptional()
  @ValidateNested()
  @Type(() => SeoDto)
  seo?: SeoDto;
}
