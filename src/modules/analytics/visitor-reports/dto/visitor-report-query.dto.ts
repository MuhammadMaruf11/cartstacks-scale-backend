import { IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { MAX_PAGE_SIZE, MAX_TOP_LIMIT, REPORT_PRESETS } from '../visitor-report.policy';

// Query string of every visitor-analytics report. The global ValidationPipe has forbidNonWhitelisted, so an unknown parameter is a 400.
// Calendar validity, from <= to, the 366-day cap and "not in the future" are enforced by resolveReportRange() (visitor-report.policy.ts).
export class VisitorReportQueryDto {
  @IsOptional()
  @IsIn(REPORT_PRESETS as unknown as string[])
  preset?: string;

  /** inclusive Dhaka calendar day, YYYY-MM-DD (preset=custom) */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10_000)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_SIZE)
  pageSize?: number;

  /** "top N" size of the short ranked lists (products, search terms, banners, campaigns, countries) */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_TOP_LIMIT)
  limit?: number;
}
