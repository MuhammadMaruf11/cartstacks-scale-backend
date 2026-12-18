import { IsObject, IsNotEmpty } from 'class-validator';

// Submitted from the storefront contact form. Shape is dynamic — it mirrors
// whatever fields are currently defined in ContactFormField (see the
// contact-form-fields module), so we accept a free-form object here and let
// the admin UI render it back using the field labels.
export class CreateContactMessageDto {
  @IsObject()
  @IsNotEmpty()
  data!: Record<string, unknown>;
}
