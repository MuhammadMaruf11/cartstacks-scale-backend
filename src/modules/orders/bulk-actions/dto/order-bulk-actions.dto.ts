import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { BULK_MAX_ORDERS } from '../../../../common/utils/bulk.util';
import { ALL_CHANNELS, BULK_PAYMENT_TARGETS, EXPORT_MAX_IDS } from '../order-bulk-actions.util';

// PHASE 11EG - request bodies of the bulk order actions. Explicit ids only (never "everything matching a filter"): the admin
// always sees exactly which orders are affected and the batch is bounded. `dryRun: true` validates and reports what WOULD
// happen and writes nothing (the "review" step). The global whitelist + forbidNonWhitelisted pipe rejects unknown fields.

export class BulkOrderIdsBase {
  @IsArray()
  @ArrayMinSize(1, { message: 'Select at least one order' })
  @ArrayMaxSize(BULK_MAX_ORDERS, { message: `A bulk action can include at most ${BULK_MAX_ORDERS} orders` })
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(64, { each: true })
  ids!: string[];

  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}

const MONEY_MAX = 9_999_999_999.99;

export class BulkOrderPaymentDto extends BulkOrderIdsBase {
  @IsIn(BULK_PAYMENT_TARGETS as unknown as string[], {
    message: `status must be one of: ${BULK_PAYMENT_TARGETS.join(', ')} (refunds and partial payments are recorded on the single order)`,
  })
  status!: 'PAID' | 'UNPAID';
}

export class BulkOrderDeleteDto extends BulkOrderIdsBase {
  // Recorded on every deleted order (kept with the soft delete and in its history).
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class BulkOrderRestoreDto extends BulkOrderIdsBase {}

/** The fields a bulk edit can set. Everything else (customer, address, items, SKU, quantity, unit price) is per order. */
export class BulkOrderEditChangesDto {
  @IsOptional()
  @IsIn(ALL_CHANNELS as unknown as string[], { message: `sourcePlatform must be one of: ${ALL_CHANNELS.join(', ')}` })
  sourcePlatform?: string;

  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MONEY_MAX) deliveryCharge?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MONEY_MAX) discountAmount?: number;
  @IsOptional() @IsString() @MaxLength(40) paymentMethod?: string;
  @IsOptional() @IsString() @MaxLength(60) externalStatus?: string;
  @IsOptional() @IsString() @MaxLength(60) externalPaymentStatus?: string;
}

export class BulkOrderEditDto extends BulkOrderIdsBase {
  @ValidateNested()
  @Type(() => BulkOrderEditChangesDto)
  changes!: BulkOrderEditChangesDto;
}

/** The same filters as the order list, so "export what I am looking at" means exactly that. */
export class BulkOrderExportFilterDto {
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  @IsOptional() @IsString() @MaxLength(30) status?: string;
  @IsOptional() @IsString() @MaxLength(30) paymentStatus?: string;
  @IsOptional() @IsString() @MaxLength(40) paymentMethod?: string;
  @IsOptional() @IsString() @MaxLength(10) source?: string;
  @IsOptional() @IsString() @MaxLength(30) sourcePlatform?: string;
  @IsOptional() @IsString() @MaxLength(80) platform?: string;
  // 11EK: same SKU filter as GET /orders, so "export what I see" matches the filtered list
  @IsOptional() @IsString() @MaxLength(100) sku?: string;
  @IsOptional() @IsString() @MaxLength(40) dateFrom?: string;
  @IsOptional() @IsString() @MaxLength(40) dateTo?: string;
}

/** Export the selected orders (ids) OR every live order matching a filter (capped). Exactly one of the two. */
export class BulkOrderExportDto {
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1, { message: 'Select at least one order' })
  @ArrayMaxSize(EXPORT_MAX_IDS, { message: `An export can include at most ${EXPORT_MAX_IDS} selected orders` })
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(64, { each: true })
  ids?: string[];

  @IsOptional()
  @ValidateNested()
  @Type(() => BulkOrderExportFilterDto)
  filter?: BulkOrderExportFilterDto;
}
