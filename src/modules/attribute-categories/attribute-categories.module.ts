import { Module } from '@nestjs/common';
import { AttributeCategoriesService } from './attribute-categories.service';
import { AttributeCategoriesController } from './attribute-categories.controller';

@Module({
  controllers: [AttributeCategoriesController],
  providers: [AttributeCategoriesService],
  exports: [AttributeCategoriesService],
})
export class AttributeCategoriesModule {}
