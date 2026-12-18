import { Module } from '@nestjs/common';
import { BrandsService } from './brands.service';
import { BrandsController } from './brands.controller';
import { StoresModule } from '../stores/stores.module';

@Module({
  // StoresModule: shop assignment from the brand side (StoresService.setStoresForBrand).
  imports: [StoresModule],
  controllers: [BrandsController],
  providers: [BrandsService],
  exports: [BrandsService],
})
export class BrandsModule {}
