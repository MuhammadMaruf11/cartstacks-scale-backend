import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Matches, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { VisitorReportQueryDto } from './visitor-report-query.dto';

export const VISITOR_MANAGEMENT_DATASETS = ['visitors', 'sessions', 'page_views', 'events', 'campaign_attribution', 'product_interactions'] as const;
export type VisitorManagementDataset = typeof VISITOR_MANAGEMENT_DATASETS[number];

export class VisitorManagementQueryDto extends VisitorReportQueryDto {
  @IsIn(VISITOR_MANAGEMENT_DATASETS)
  dataset!: VisitorManagementDataset;

  @IsOptional() @IsString() @MaxLength(120)
  q?: string;

  @IsOptional() @IsString() @MaxLength(100)
  campaign?: string;

  @IsOptional() @IsString() @MaxLength(100)
  source?: string;

  @IsOptional() @IsString() @MaxLength(100)
  medium?: string;

  @IsOptional() @IsIn(['newest', 'oldest', 'count_desc'])
  sort?: 'newest' | 'oldest' | 'count_desc';
}

export class VisitorDeleteDto {
  @IsString() @Matches(/^[a-f0-9]{64}$/)
  confirmation!: string;

  @IsIn([true])
  confirm!: true;

  @Type(() => Number) @IsInt() @IsIn([1])
  expectedVisitors!: 1;

  @Type(() => Number) @IsInt() @Min(0)
  expectedSessions!: number;

  @Type(() => Number) @IsInt() @Min(0)
  expectedPageViews!: number;

  @Type(() => Number) @IsInt() @Min(0)
  expectedEvents!: number;
}

export class VisitorBulkDeletePreviewDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @IsUUID('4', { each: true })
  visitorIds!: string[];
}

export class VisitorBulkDeleteDto extends VisitorBulkDeletePreviewDto {
  @IsIn([true])
  confirm!: true;

  @IsString() @Matches(/^[a-f0-9]{64}$/)
  confirmation!: string;

  @Type(() => Number) @IsInt() @Min(1) @Max(50)
  expectedVisitors!: number;

  @Type(() => Number) @IsInt() @Min(0)
  expectedSessions!: number;

  @Type(() => Number) @IsInt() @Min(0)
  expectedPageViews!: number;

  @Type(() => Number) @IsInt() @Min(0)
  expectedEvents!: number;
}
