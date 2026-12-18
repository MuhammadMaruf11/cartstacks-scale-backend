import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsDateString, IsEnum, IsIn, IsOptional, IsString, IsUUID, MaxLength, ValidateNested } from 'class-validator';
import { NewsletterChannel } from '@prisma/client';
import { trimString } from '../../../../common/utils/dto-transforms';

// PHASE 12B — the filters an export may reuse (same meaning as the Contacts list). Paging / sorting are not part of an export.
export class SubscriberCsvExportFiltersDto {
  @IsOptional() @Transform(trimString) @IsString() @MaxLength(120) search?: string;
  @IsOptional() @IsIn(['NONE', 'OPTED_IN', 'WITHDRAWN']) consent?: 'NONE' | 'OPTED_IN' | 'WITHDRAWN';
  @IsOptional() @Transform(trimString) @IsString() @MaxLength(40) source?: string;
  @IsOptional() @IsDateString() createdFrom?: string;
  @IsOptional() @IsDateString() createdTo?: string;
  @IsOptional() @IsEnum(NewsletterChannel) statusChannel?: NewsletterChannel;
  @IsOptional() @IsIn(['NONE', 'PENDING', 'SENT', 'FAILED']) status?: 'NONE' | 'PENDING' | 'SENT' | 'FAILED';
}

export class SubscriberCsvExportDto {
  @IsIn(['all', 'selected', 'filtered']) scope!: 'all' | 'selected' | 'filtered';
  @IsOptional() @IsArray() @ArrayMaxSize(1000) @IsUUID('all', { each: true }) ids?: string[];
  @IsOptional() @ValidateNested() @Type(() => SubscriberCsvExportFiltersDto) filters?: SubscriberCsvExportFiltersDto;
}
