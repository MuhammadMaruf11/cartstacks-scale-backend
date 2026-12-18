import { Module } from '@nestjs/common';
import { ProductLiveService } from './product-live.service';

// Small stand-alone module so both ProductsModule (admin product edits) and
// InventoryModule (stock adjustments) can publish without depending on each other.
@Module({
  providers: [ProductLiveService],
  exports: [ProductLiveService],
})
export class ProductLiveModule {}
