import { IsIn, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { PRODUCT_EVENT_TYPES } from '../product-analytics.policy';
import type { ProductEventTypeName } from '../product-analytics.policy';

// Only what the browser knows. No user data is accepted, and referrer / user agent are never taken from the body.
export class TrackProductEventDto {
  @IsIn(PRODUCT_EVENT_TYPES as unknown as string[])
  type!: ProductEventTypeName;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_-]+$/)
  productId!: string;

  // Optional. When present it must be a variation OF productId (checked server-side), otherwise the event is dropped.
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_-]+$/)
  productVariationId?: string;

  // Same random per-tab id the page-view beacon uses (crypto.randomUUID()). Not a user identifier; never returned by any API.
  @IsString()
  @MaxLength(128)
  @Matches(/^[A-Za-z0-9_-]{8,128}$/)
  sessionId!: string;
}
