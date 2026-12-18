import { IsString, IsNotEmpty, IsNumber, IsOptional, IsBoolean, IsInt, Min, Max, ValidateIf } from 'class-validator';
import { Type } from 'class-transformer';

export class CreateDeliveryChargeDto {
  @IsString()
  @IsNotEmpty()
  zoneName!: string;

  // Base delivery charge, covering weight up to baseWeight (kg). Not required
  // when the zone uses the weight-band tariff (the server then derives it from
  // bandFirstCharge so "from ৳X" displays stay correct).
  @ValidateIf((o: CreateDeliveryChargeDto) => !o.useWeightBands)
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  charge?: number;

  // WEIGHT-BAND TARIFF. true = this zone is priced by the three band rates
  // below (up to 500 g / next 500 g / each additional 1,000 g) instead of
  // charge + baseWeight + additionalWeightUnit + additionalCharge. When true all
  // three rates are required (checked again in DeliveryChargeService, which also
  // covers partial PATCH updates).
  @IsBoolean()
  @IsOptional()
  useWeightBands?: boolean;

  // Rate for weight up to and including 500 g.
  @ValidateIf((o: CreateDeliveryChargeDto) => !!o.useWeightBands)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000)
  @Type(() => Number)
  bandFirstCharge?: number | null;

  // Added when weight is above 500 g (up to 1,000 g): the "next 500 g".
  @ValidateIf((o: CreateDeliveryChargeDto) => !!o.useWeightBands)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000)
  @Type(() => Number)
  bandSecondCharge?: number | null;

  // Added for EACH started 1,000 g above 1,000 g.
  @ValidateIf((o: CreateDeliveryChargeDto) => !!o.useWeightBands)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000)
  @Type(() => Number)
  bandExtraCharge?: number | null;

  // Weight (kg) covered by the base charge. Example: 1 = "first 1 KG".
  @IsNumber()
  @Min(0.01)
  @IsOptional()
  @Type(() => Number)
  baseWeight?: number;

  // The weight increment (kg) that each additionalCharge applies to.
  // Example: 1 = "every additional 1 KG".
  @IsNumber()
  @Min(0.01)
  @IsOptional()
  @Type(() => Number)
  additionalWeightUnit?: number;

  // Charge billed per additionalWeightUnit of weight above baseWeight.
  @IsNumber()
  @Min(0)
  @IsOptional()
  @Type(() => Number)
  additionalCharge?: number;

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  // Marks this zone as "Dhaka" for features that need that distinction —
  // currently the customer-specific post-order delivery coupon (see
  // Coupon.outsideZoneDiscountValue / CustomerCouponService). Optional;
  // defaults to false, matching every existing zone.
  @IsBoolean()
  @IsOptional()
  isDhaka?: boolean;

  // DELIVERY-HIERARCHY EXTENSION (see audit report, "Delivery Zone"
  // section) — optional grouping so the checkout page can offer a
  // Division → (District →) Zone cascading selector without a brand-new
  // administrative-region schema. Unset by default; admins opt in per zone.
  @IsString()
  @IsOptional()
  division?: string;

  @IsString()
  @IsOptional()
  district?: string;

  // Estimated delivery window (days) shown to customers who pick this zone. Send both, or
  // both as null to clear. max >= min is enforced by the service (also for partial PATCH).
  @ValidateIf((o: CreateDeliveryChargeDto) => o.minDeliveryDays !== null && o.minDeliveryDays !== undefined)
  @IsInt()
  @Min(0)
  @Max(365)
  @Type(() => Number)
  minDeliveryDays?: number | null;

  @ValidateIf((o: CreateDeliveryChargeDto) => o.maxDeliveryDays !== null && o.maxDeliveryDays !== undefined)
  @IsInt()
  @Min(0)
  @Max(365)
  @Type(() => Number)
  maxDeliveryDays?: number | null;
}
