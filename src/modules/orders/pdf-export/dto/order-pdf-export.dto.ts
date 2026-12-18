import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { MAX_COLUMNS, PDF_LAYOUTS, PDF_ORIENTATIONS, PDF_PAPERS } from '../order-pdf-export.columns';
import { MAX_SELECTED_IDS, SORT_FIELDS } from '../order-pdf-export.core';

/**
 * The filters of All Orders, exactly the fields GET /orders takes (the app validates with forbidNonWhitelisted, so a filter must be
 * declared to be sent). Page and limit are deliberately NOT here: an export is never "the visible page".
 */
export class OrderPdfFilterDto {
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  @IsOptional() @IsString() @MaxLength(30) status?: string;
  @IsOptional() @IsString() @MaxLength(30) paymentStatus?: string;
  @IsOptional() @IsString() @MaxLength(40) paymentMethod?: string;
  @IsOptional() @IsString() @MaxLength(10) source?: string;
  @IsOptional() @IsString() @MaxLength(30) sourcePlatform?: string;
  @IsOptional() @IsString() @MaxLength(80) platform?: string;
  @IsOptional() @IsString() @MaxLength(100) sku?: string;
  @IsOptional() @IsString() @MaxLength(40) dateFrom?: string;
  @IsOptional() @IsString() @MaxLength(40) dateTo?: string;
}

export class OrderPdfExportDto {
  /** The selected orders (may span several pages). Exactly one of ids / filter. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_SELECTED_IDS, { message: `An export can include at most ${MAX_SELECTED_IDS} selected orders` })
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(64, { each: true })
  ids?: string[];

  /** Everything matching the current filters (not just the visible page). */
  @IsOptional() @ValidateNested() @Type(() => OrderPdfFilterDto) filter?: OrderPdfFilterDto;

  /** The matching count the user saw; a different live count is refused with 409 SELECTION_CHANGED. */
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) expectedTotal?: number;

  @IsIn(PDF_LAYOUTS as unknown as string[]) layout!: (typeof PDF_LAYOUTS)[number];
  @IsOptional() @IsIn(PDF_ORIENTATIONS as unknown as string[]) orientation?: (typeof PDF_ORIENTATIONS)[number];
  @IsOptional() @IsIn(PDF_PAPERS as unknown as string[]) paper?: (typeof PDF_PAPERS)[number];

  @IsOptional() @IsArray() @ArrayMaxSize(MAX_COLUMNS) @IsString({ each: true }) @MaxLength(40, { each: true }) columns?: string[];
  @IsOptional() @IsString() @MaxLength(120) title?: string;
  @IsOptional() @IsBoolean() groupItems?: boolean;
  @IsOptional() @IsBoolean() includeTotals?: boolean;

  /** The list's sort, so the PDF lists the orders as the list shows them. */
  @IsOptional() @IsIn(SORT_FIELDS as unknown as string[]) sortBy?: string;
  @IsOptional() @IsIn(['asc', 'desc']) sortOrder?: string;

  @IsOptional() @IsIn(['DOWNLOAD', 'PRINT']) intent?: 'DOWNLOAD' | 'PRINT';
  @IsOptional() @IsString() @MaxLength(64) requestId?: string;
  @IsOptional() @IsBoolean() acknowledgeSkipped?: boolean;
}
