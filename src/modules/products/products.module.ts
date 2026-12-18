import { Module } from '@nestjs/common';
import { ProductsService } from './products.service';
import { ProductsController } from './products.controller';
import { CloudinaryModule } from 'src/common/modules/cloudinary.module';
import { ProductAttributesService } from './product-attributes.service';
import { RbacModule } from '../rbac/rbac.module';
import { StoresModule } from '../stores/stores.module';
import { ProductLiveModule } from './product-live.module';
import { ProductsBulkController } from './products-bulk.controller';
import { ProductsBulkService } from './products-bulk.service';
import { ProductInlineEditService } from './product-inline-edit.service';

@Module({
  // RbacModule for PermissionsService — see the per-field permission check
  // in ProductsService.updateFlags() (Product & Catalog phase, section D).
  imports: [CloudinaryModule, RbacModule, StoresModule, ProductLiveModule],
  controllers: [ProductsController, ProductsBulkController],
  providers: [ProductsService, ProductAttributesService, ProductsBulkService, ProductInlineEditService],
  exports: [ProductsService, ProductAttributesService],
})
export class ProductsModule {}
