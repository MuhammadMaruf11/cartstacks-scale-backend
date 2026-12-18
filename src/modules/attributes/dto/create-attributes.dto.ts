import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { AttributeInputType, AttributeUsage } from '@prisma/client';

// One option of an option-based attribute (select / multi-select / radio /
// color / swatch). `id` is present when editing an existing option so it keeps
// its identity (products reference options by id).
export class AttributeOptionInputDto {
  @IsOptional()
  @IsString()
  id?: string;

  @IsString()
  @IsNotEmpty({ message: 'Option label is required' })
  @MaxLength(120)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  label!: string;

  @IsOptional()
  @IsString()
  @MaxLength(9)
  colorHex?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  imageUrl?: string;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class CreateAttributeDto {
  @IsString()
  @IsNotEmpty({ message: 'Attribute name is required' })
  @MaxLength(120)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  name!: string;

  // Optional stable key; defaults to a slug of the name.
  @IsOptional()
  @IsString()
  @MaxLength(80)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: 'Code may only contain lowercase letters, numbers and hyphens',
  })
  code?: string;

  @IsOptional()
  @IsString()
  attributeCategoryId?: string;

  @IsEnum(AttributeInputType)
  inputType!: AttributeInputType;

  @IsOptional()
  @IsEnum(AttributeUsage)
  usage?: AttributeUsage;

  @IsOptional()
  @IsBoolean()
  isRequired?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  placeholder?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  helpText?: string;

  // string | number | boolean | string[] depending on input type — validated
  // by the attribute engine, not by class-validator.
  @IsOptional()
  defaultValue?: unknown;

  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  sortOrder?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AttributeOptionInputDto)
  options?: AttributeOptionInputDto[];
}
