import { PartialType } from '@nestjs/mapped-types';
import { CreateAttributeCategoryDto } from './create-attribute-categories.dto';

export class UpdateAttributeCategoryDto extends PartialType(CreateAttributeCategoryDto) {}
