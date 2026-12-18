import { PartialType } from '@nestjs/mapped-types';
import { CreateAttributeDto } from './create-attributes.dto';

// `options`, when present, is the COMPLETE desired option list (sync
// semantics); omit it to leave options untouched.
export class UpdateAttributeDto extends PartialType(CreateAttributeDto) {}
