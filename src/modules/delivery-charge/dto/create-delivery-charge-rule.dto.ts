import { IsString, IsNotEmpty, IsBoolean, IsOptional, IsInt, IsObject } from 'class-validator';

// conditionType/actionType are validated as non-empty strings rather than
// a fixed enum here — the evaluator (applyDeliveryChargeRules in
// delivery-charge.util.ts) is the single source of truth for which values
// it actually understands, and safely no-ops on ones it doesn't (see the
// "fails safe" comments there) rather than this DTO needing to be kept in
// lockstep with every type the evaluator supports.
export class CreateDeliveryChargeRuleDto {
  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  @IsInt()
  @IsOptional()
  priority?: number;

  @IsString()
  @IsNotEmpty()
  conditionType!: string;

  @IsObject()
  conditionParams!: Record<string, any>;

  @IsString()
  @IsNotEmpty()
  actionType!: string;

  @IsObject()
  actionParams!: Record<string, any>;
}
