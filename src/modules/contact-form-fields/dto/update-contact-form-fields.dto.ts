import { PartialType } from '@nestjs/mapped-types';
import { CreateContactFormFieldDto } from './create-contact-form-fields.dto';

export class UpdateContactFormFieldDto extends PartialType(CreateContactFormFieldDto) {}
