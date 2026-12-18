import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { EXPENSE_CATEGORIES, EXPENSE_METHODS, MAX_EXPENSE_AMOUNT } from '../expense.constants';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const YMD = /^\d{4}-\d{2}-\d{2}$/;

export class CreateExpenseDto {
  // DECIMAL(12,2): at most 2 decimals, strictly positive.
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(MAX_EXPENSE_AMOUNT) amount!: number;
  /** the business day, Dhaka calendar date; may not be in the future */
  @Matches(YMD, { message: 'expenseDate must be YYYY-MM-DD' }) expenseDate!: string;
  @IsIn([...EXPENSE_CATEGORIES]) category!: string;
  @IsIn([...EXPENSE_METHODS]) method!: string;
  @Transform(trim) @IsString() @IsNotEmpty() @MaxLength(500) description!: string;
  @Transform(trim) @IsOptional() @IsString() @MaxLength(100) reference?: string;
  /** client retry key (UUID); a double submit with the same key records once */
  @IsOptional() @IsString() @MinLength(8) @MaxLength(100) idempotencyKey?: string;
}

export class UpdateExpenseDto {
  /** the `version` the admin was looking at; a mismatch means someone else edited it */
  @Type(() => Number) @IsInt() @Min(1) expectedVersion!: number;
  /** why the entry is being changed (kept in the audit log) */
  @Transform(trim) @IsString() @IsNotEmpty() @MaxLength(500) reason!: string;

  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(MAX_EXPENSE_AMOUNT) amount?: number;
  @IsOptional() @Matches(YMD, { message: 'expenseDate must be YYYY-MM-DD' }) expenseDate?: string;
  @IsOptional() @IsIn([...EXPENSE_CATEGORIES]) category?: string;
  @IsOptional() @IsIn([...EXPENSE_METHODS]) method?: string;
  @Transform(trim) @IsOptional() @IsString() @IsNotEmpty() @MaxLength(500) description?: string;
  @Transform(trim) @IsOptional() @IsString() @MaxLength(100) reference?: string;
}

export class VoidExpenseDto {
  @Transform(trim) @IsString() @IsNotEmpty() @MaxLength(500) reason!: string;
}
