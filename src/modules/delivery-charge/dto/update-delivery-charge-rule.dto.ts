import { PartialType } from '@nestjs/mapped-types';
import { CreateDeliveryChargeRuleDto } from './create-delivery-charge-rule.dto';

export class UpdateDeliveryChargeRuleDto extends PartialType(CreateDeliveryChargeRuleDto) {}
