import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { AttributeInputType, AttributeUsage } from '@prisma/client';

const toBool = ({ obj, key }: { obj: Record<string, unknown>; key: string }) => {
  const raw = obj[key];
  if (raw === undefined || raw === '') return undefined;
  if (raw === true || raw === 'true' || raw === '1') return true;
  if (raw === false || raw === 'false' || raw === '0') return false;
  return raw;
};

export class QueryAttributesDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200)
  limit?: number;

  @IsOptional() @IsString()
  search?: string;

  @IsOptional() @IsString()
  attributeCategoryId?: string;

  @IsOptional() @IsEnum(AttributeUsage)
  usage?: AttributeUsage;

  @IsOptional() @IsEnum(AttributeInputType)
  inputType?: AttributeInputType;

  @IsOptional() @Transform(toBool) @IsBoolean()
  isActive?: boolean;
}

export class CatalogAttributesDto {
  @IsOptional() @IsString()
  search?: string;

  // Comma-separated attribute ids to include even when INACTIVE — the product
  // form passes the attributes a product already uses so a deactivated
  // attribute never disappears from an existing product.
  @IsOptional() @IsString()
  includeIds?: string;
}
