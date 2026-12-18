import { IsBoolean, IsOptional } from 'class-validator';

// PHASE 08C: optional body of POST :id/discard. A batch that has already been started (interrupted, or with imported orders) is only
// discarded with `confirm: true`; a plain preview needs no body (08A/08B behaviour unchanged).
export class DiscardHistoricalImportDto {
  @IsOptional()
  @IsBoolean()
  confirm?: boolean;
}
