import { PartialType } from '@nestjs/mapped-types';
import { CreatePopupModalDto } from './create-popup-modal.dto';

export class UpdatePopupModalDto extends PartialType(CreatePopupModalDto) {}
