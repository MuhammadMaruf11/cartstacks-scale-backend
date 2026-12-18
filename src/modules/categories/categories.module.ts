import { Module } from '@nestjs/common';
import { CategoriesService } from './categories.service';
import { CategoriesController } from './categories.controller';
import { StoresModule } from '../stores/stores.module';

@Module({
  // StoresModule: re-parent guard + shop assignment from the category side.
  imports: [StoresModule],
  controllers: [CategoriesController],
  providers: [CategoriesService],
  exports: [CategoriesService],
})
export class CategoriesModule {}
