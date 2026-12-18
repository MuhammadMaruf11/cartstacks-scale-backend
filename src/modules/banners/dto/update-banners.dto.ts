import { PartialType } from '@nestjs/mapped-types';
import { CreateBannerDto } from './create-banners.dto';

export class UpdateBannerDto extends PartialType(CreateBannerDto) {}
