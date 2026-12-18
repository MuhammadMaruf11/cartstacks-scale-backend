import { IsIn, IsInt, IsOptional, IsString, Matches, Min, Max } from 'class-validator';
import { VisitorReportQueryDto } from './visitor-report-query.dto';

export class VisitorDataExportQueryDto extends VisitorReportQueryDto {
  @IsIn(['visitors', 'sessions', 'page_views', 'events', 'campaign_attribution', 'product_interactions'])
  dataset!: 'visitors' | 'sessions' | 'page_views' | 'events' | 'campaign_attribution' | 'product_interactions';

  @IsOptional() @IsString() @Matches(/^.{1,120}$/)
  q?: string;

  @IsOptional() @IsString() @Matches(/^.{1,100}$/)
  campaign?: string;

  @IsOptional() @IsString() @Matches(/^.{1,100}$/)
  source?: string;

  @IsOptional() @IsString() @Matches(/^.{1,100}$/)
  medium?: string;
}

export class VisitorExportAuditDto {
  @IsIn(['visitors', 'sessions', 'page_views', 'events', 'campaign_attribution', 'product_interactions'])
  dataset!: string;

  @IsIn(['json', 'csv'])
  format!: 'json' | 'csv';

  @IsInt() @Min(0) @Max(1000000)
  recordCount!: number;

  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/)
  fromDate!: string;

  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/)
  toDate!: string;
}

export class VisitorRetentionQueryDto {
  @IsOptional() @IsString() @Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/)
  before?: string;

  @IsOptional() @IsString() @Matches(/^.{1,100}$/)
  campaign?: string;
}

export class VisitorRetentionCleanupDto extends VisitorRetentionQueryDto {
  @IsIn([true])
  confirm!: true;

  @IsString() @Matches(/^[a-f0-9]{64}$/)
  confirmation!: string;

  @IsInt() @Min(0)
  expectedVisitors!: number;

  @IsInt() @Min(0)
  expectedSessions!: number;

  @IsInt() @Min(0)
  expectedPageViews!: number;

  @IsInt() @Min(0)
  expectedEvents!: number;
}
