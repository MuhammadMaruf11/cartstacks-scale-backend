import { Type } from 'class-transformer';
import { IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import {
  ELIGIBLE_SORT_FIELDS,
  INVOICE_LIST_MAX_LIMIT,
  INVOICE_LIST_ORDER_STATUSES,
  INVOICE_SORT_FIELDS,
  PAYMENT_STATUSES,
  SEARCH_MAX_LENGTH,
} from '../invoice-query.util';

const YMD = /^\d{4}-\d{2}-\d{2}$/;

// The app-wide ValidationPipe is whitelist + forbidNonWhitelisted, so every accepted query key is declared here. The values
// are validated here AND re-normalised by invoice-query.util (clamped / whitelisted) before they reach Prisma.
class ListQueryBaseDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1_000_000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(INVOICE_LIST_MAX_LIMIT) limit?: number;
  @IsOptional() @IsString() @MaxLength(SEARCH_MAX_LENGTH) search?: string;
  @IsOptional() @IsIn([...PAYMENT_STATUSES]) paymentStatus?: string;
  @IsOptional() @IsString() @MaxLength(60) platform?: string;
  /** inclusive Dhaka calendar day, YYYY-MM-DD */
  @IsOptional() @Matches(YMD, { message: 'dateFrom must be YYYY-MM-DD' }) dateFrom?: string;
  @IsOptional() @Matches(YMD, { message: 'dateTo must be YYYY-MM-DD' }) dateTo?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) minTotal?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) maxTotal?: number;
  @IsOptional() @IsIn(['asc', 'desc']) sortOrder?: 'asc' | 'desc';
}

/** GET /invoices */
export class InvoiceListQueryDto extends ListQueryBaseDto {
  @IsOptional() @IsIn([...INVOICE_LIST_ORDER_STATUSES]) orderStatus?: string;
  @IsOptional() @IsIn([...INVOICE_SORT_FIELDS]) sortBy?: string;
}

/** GET /invoices/eligible-orders (the generate-invoices picker) */
export class EligibleOrdersQueryDto extends ListQueryBaseDto {
  @IsOptional() @IsIn([...INVOICE_LIST_ORDER_STATUSES]) orderStatus?: string;
  @IsOptional() @IsIn([...ELIGIBLE_SORT_FIELDS]) sortBy?: string;
}
