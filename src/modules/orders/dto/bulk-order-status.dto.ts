import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { BULK_MAX_ORDERS } from '../../../common/utils/bulk.util';
import { BULK_STATUS_TARGETS } from '../bulk-actions/order-bulk-actions.util';

export class BulkOrderStatusDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Select at least one order' })
  @ArrayMaxSize(BULK_MAX_ORDERS, { message: `A bulk action can include at most ${BULK_MAX_ORDERS} orders` })
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(64, { each: true })
  ids!: string[];

  // 11EG: any target the single-order path offers except PENDING (see classifyStatusChange). The target is only a REQUEST: every
  // order is checked against its own transition table, reopening a finished order is skipped, and each order is moved by
  // OrdersService.updateStatus, so stock, invoice and the per-status permission are exactly the single-order ones.
  @IsIn(BULK_STATUS_TARGETS as unknown as string[], {
    message: `status must be one of: ${BULK_STATUS_TARGETS.join(', ')}`,
  })
  status!: (typeof BULK_STATUS_TARGETS)[number];

  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}
