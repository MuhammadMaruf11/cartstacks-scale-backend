import { Transform, Type } from 'class-transformer';
import {
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  Max,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { QuestionSource, QuestionStatus } from '@prisma/client';
import { toBooleanQuery, trimString } from '../../../common/utils/dto-transforms';

export class PublicQuestionsQueryDto {
  @IsOptional()
  @IsUUID()
  productId?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  // ADMIN_FAQ = official FAQ written by the team; CUSTOMER = questions shoppers asked.
  // Omitted = both (what category pages and the general FAQ page have always shown).
  @IsOptional()
  @IsEnum(QuestionSource)
  source?: QuestionSource;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  limit?: number;
}

// Customer submission. Plain text only; exactly one target (checked in the service).
// There is deliberately NO `source` / `status` / `answer` field: the server decides those.
export class AskQuestionDto {
  @IsOptional()
  @IsUUID()
  productId?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @Transform(trimString)
  @IsString()
  @MinLength(10, { message: 'Please write at least 10 characters' })
  @MaxLength(500)
  question!: string;

  @Transform(trimString)
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  name!: string;

  @IsOptional()
  @Transform(trimString)
  @ValidateIf((o: AskQuestionDto) => !!o.email)
  @IsEmail()
  @MaxLength(120)
  email?: string;

  // Honeypot: real users never see or fill this; bots do. Silently accepted and dropped.
  @IsOptional()
  @IsString()
  @MaxLength(200)
  website?: string;
}

export class AdminQuestionsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsIn(['product', 'category', 'global'])
  target?: 'product' | 'category' | 'global';

  @IsOptional()
  @IsUUID()
  productId?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @IsOptional()
  @IsEnum(QuestionStatus)
  status?: QuestionStatus;

  @IsOptional()
  @IsEnum(QuestionSource)
  source?: QuestionSource;

  // Raw-value transform: implicit conversion would turn "false" into true.
  @IsOptional()
  @Transform(toBooleanQuery)
  unanswered?: boolean;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(120)
  search?: string;
}

// Admin creates a Q&A directly (FAQ tab of a product / category form).
export class AdminCreateQuestionDto {
  @IsOptional()
  @IsUUID()
  productId?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @Transform(trimString)
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  question!: string;

  @Transform(trimString)
  @IsString()
  @MinLength(1)
  @MaxLength(3000)
  answer!: string;

  @IsOptional()
  @IsEnum(QuestionStatus)
  status?: QuestionStatus;
}

export class AdminUpdateQuestionDto {
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  question?: string;

  // "" clears the answer
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(3000)
  answer?: string;

  @IsOptional()
  @IsEnum(QuestionStatus)
  status?: QuestionStatus;
}
