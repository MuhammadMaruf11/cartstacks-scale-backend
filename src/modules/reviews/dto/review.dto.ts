import { Transform, Type } from 'class-transformer';
import { ReviewImageStatus } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { toBooleanQuery, trimString } from '../../../common/utils/dto-transforms';

// REVIEWS (Prompt 5–6). Reviews are PLAIN TEXT (rendered escaped on the
// storefront); optional text may be sent as "" to clear it.
export class CreateReviewDto {
  @IsUUID()
  productId: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating: number;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(120)
  title?: string;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(2000)
  comment?: string;
}

/** Customer edit of their OWN review — the product can never change. */
export class UpdateReviewDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating?: number;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(120)
  title?: string;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(2000)
  comment?: string;
}

export class QueryReviewsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class AdminQueryReviewsDto extends QueryReviewsDto {
  @IsOptional()
  @IsUUID()
  productId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsIn([1, 2, 3, 4, 5])
  rating?: number;

  // Raw-value transform: implicit conversion would turn "false" into true.
  @IsOptional()
  @Transform(toBooleanQuery)
  @IsBoolean()
  isVisible?: boolean;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(120)
  search?: string;
}

export class SetReviewVisibilityDto {
  @IsBoolean()
  isVisible: boolean;
}

export class SetReviewImageStatusDto {
  @IsEnum(ReviewImageStatus)
  status: ReviewImageStatus;
}
