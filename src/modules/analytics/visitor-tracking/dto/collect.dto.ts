import { ArrayMaxSize, IsArray, IsIn, IsNumber, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { MAX_BATCH_ITEMS } from '../visitor-tracking.policy';

// The ENVELOPE is validated here (shape, id format, array size). Each item inside `items` is validated, normalised and
// allow-listed by parseBatchItems() in visitor-tracking.policy.ts: an item that fails is dropped without failing the batch.
// Nothing in this DTO is an IP address, user agent or referrer: those are read from the request headers on the server.
export class CollectDto {
  // Long-lived random first-party id (localStorage). Not derived from the device.
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{8,64}$/)
  visitorId!: string;

  // Random id of the current visit (rotated after the inactivity timeout).
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{8,64}$/)
  sessionId!: string;

  // What allowed this tracking: the visitor accepted ('granted') or the site has no consent gate ('not_required').
  @IsIn(['granted', 'not_required'])
  consent!: 'granted' | 'not_required';

  @IsArray()
  @ArrayMaxSize(MAX_BATCH_ITEMS)
  items!: unknown[];

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(20000)
  screenWidth?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(20000)
  screenHeight?: number;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/)
  language?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_+./-]{1,64}$/)
  timezone?: string;
}
