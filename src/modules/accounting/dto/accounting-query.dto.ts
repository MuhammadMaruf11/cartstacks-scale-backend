import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { EXPENSE_CATEGORIES, EXPENSE_METHODS } from '../expense.constants';

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export class PeriodQueryDto {
  /** inclusive Dhaka date, YYYY-MM-DD (default: 29 days before `to`) */
  @IsOptional() @Matches(YMD, { message: 'from must be YYYY-MM-DD' }) from?: string;
  /** inclusive Dhaka date, YYYY-MM-DD (default: today in Dhaka) */
  @IsOptional() @Matches(YMD, { message: 'to must be YYYY-MM-DD' }) to?: string;
}

export class PagedPeriodQueryDto extends PeriodQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

export class TransactionsQueryDto extends PagedPeriodQueryDto {
  @IsOptional() @IsIn(['ALL', 'RECEIPT', 'REFUND']) type?: 'ALL' | 'RECEIPT' | 'REFUND';
  @IsOptional() @IsString() @MaxLength(30) method?: string;
}

export class CollectionsQueryDto extends PagedPeriodQueryDto {
  @IsOptional() @IsIn(['ALL', 'OUTSTANDING', 'SETTLED']) view?: 'ALL' | 'OUTSTANDING' | 'SETTLED';
}

export class ExpensesQueryDto extends PagedPeriodQueryDto {
  @IsOptional() @IsIn([...EXPENSE_CATEGORIES]) category?: string;
  @IsOptional() @IsIn([...EXPENSE_METHODS]) method?: string;
  @IsOptional() @IsIn(['ACTIVE', 'VOIDED', 'ALL']) status?: 'ACTIVE' | 'VOIDED' | 'ALL';
}

/** Export accepts the filters of whichever dataset is requested. */
export class ExportQueryDto extends PeriodQueryDto {
  @IsOptional() @IsIn(['ALL', 'RECEIPT', 'REFUND']) type?: 'ALL' | 'RECEIPT' | 'REFUND';
  @IsOptional() @IsString() @MaxLength(30) method?: string;
  @IsOptional() @IsIn(['ALL', 'OUTSTANDING', 'SETTLED']) view?: 'ALL' | 'OUTSTANDING' | 'SETTLED';
  @IsOptional() @IsIn([...EXPENSE_CATEGORIES]) category?: string;
  @IsOptional() @IsIn(['ACTIVE', 'VOIDED', 'ALL']) status?: 'ACTIVE' | 'VOIDED' | 'ALL';
}
