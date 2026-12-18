import { PartialType } from '@nestjs/mapped-types';
import { CreateQueryDto } from './create-queries.dto';

export class UpdateQueryDto extends PartialType(CreateQueryDto) {}
