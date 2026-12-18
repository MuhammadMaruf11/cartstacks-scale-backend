import { PartialType, PickType } from '@nestjs/mapped-types';
import { CreateSubscriberDto } from './create-subscribers.dto';

// Admin edit: the address only. Consent is never changed here (use the newsletter consent actions).
export class UpdateSubscriberDto extends PartialType(PickType(CreateSubscriberDto, ['email'] as const)) {}
