import { PartialType } from '@nestjs/mapped-types';
import { CreatePolicyDto } from './create-policies.dto';

export class UpdatePolicyDto extends PartialType(CreatePolicyDto) {}
