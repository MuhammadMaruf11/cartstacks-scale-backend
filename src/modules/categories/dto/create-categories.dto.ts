import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsBoolean,
  IsInt,
  MaxLength,
  IsUUID,
  Matches,
  ValidateIf,
} from 'class-validator';
import { HTTP_URL_PATTERN } from '../../../common/utils/slug.util';
import { Transform, TransformFnParams } from 'class-transformer';

// This DTO is now also accepted via multipart/form-data (see
// CategoriesController — needed to support optional image upload), where
// every non-file field arrives as a plain string. Mirrors the same
// transforms already used in products/dto/create-products.dto.ts, kept
// local here rather than shared to avoid coupling the two modules.
//
// IMPORTANT: the global ValidationPipe uses `enableImplicitConversion: true`
// (see main.ts), which applies a native `Boolean(...)` cast to string values
// on boolean-typed properties — and in JS any non-empty string, including
// "false", is truthy. Reading the raw value off the source object (rather
// than trusting `value`, which may already be coerced) avoids that.
const transformBoolean = ({ value, key, obj }: TransformFnParams) => {
  const raw = obj && key !== undefined && key in obj ? obj[key] : value;
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (raw === true || raw === 'true' || raw === 1 || raw === '1') return true;
  if (raw === false || raw === 'false' || raw === 0 || raw === '0')
    return false;
  return raw;
};

const transformNumber = ({ value }: TransformFnParams) => {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  return isNaN(num) ? value : num;
};

export class CreateCategoryDto {
  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsString()
  @IsNotEmpty()
  slug!: string;

  @IsString()
  @IsOptional()
  description?: string;

  // Populated from the uploaded file (if any) by CategoriesService — this
  // field also still accepts a plain URL string directly for API consumers
  // that don't upload a file (e.g. JSON requests), so existing integrations
  // keep working.
  @IsString()
  @IsOptional()
  image?: string;

  // Multipart requests can't send a literal `null` (everything becomes a
  // string) — an empty string is how the frontend signals "clear the
  // parent, make this a root category" there, while the field being
  // entirely absent means "leave unchanged" (see CategoriesService.update).
  @Transform(({ value }: TransformFnParams) =>
    value === '' ? null : value,
  )
  @IsUUID()
  @IsOptional()
  parentId?: string | null;

  @Transform(transformBoolean)
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  @Transform(transformNumber)
  @IsInt()
  @IsOptional()
  sortOrder?: number;

  @IsString()
  @MaxLength(300)
  @IsOptional()
  seoTitle?: string;

  @IsString()
  @MaxLength(1000)
  @IsOptional()
  seoDescription?: string;

  // Optional canonical override: absolute http(s) URL; '' clears it (stored as NULL).
  @ValidateIf((_o, v) => v !== undefined && v !== null && v !== '')
  @IsString()
  @MaxLength(500)
  @Matches(HTTP_URL_PATTERN, { message: 'Canonical URL must be an absolute http(s) URL' })
  canonicalUrl?: string;
}
