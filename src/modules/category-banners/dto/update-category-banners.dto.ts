import { PartialType } from '@nestjs/mapped-types';
import { CreateCategoryBannerDto } from './create-category-banners.dto';

export class UpdateCategoryBannerDto extends PartialType(CreateCategoryBannerDto) {}
