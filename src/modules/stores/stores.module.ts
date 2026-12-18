import { Module } from '@nestjs/common';
import { StoresService } from './stores.service';
import { StoresController } from './stores.controller';
import { StoreRelationsService } from './store-relations.service';

// StoreRelationsService is exported: ProductsService (product create/update
// validation), CategoriesService (re-parent guard) and BrandsService use it.
@Module({
  controllers: [StoresController],
  providers: [StoresService, StoreRelationsService],
  exports: [StoresService, StoreRelationsService],
})
export class StoresModule {}
