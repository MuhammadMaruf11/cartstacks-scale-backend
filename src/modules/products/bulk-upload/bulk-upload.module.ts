import { Module } from '@nestjs/common';
import { ProductsModule } from '../products.module';
import { StoresModule } from '../../stores/stores.module';
import { BulkUploadService } from './bulk-upload.service';
import { BulkUploadController } from './bulk-upload.controller';
import { ProductImportController } from './product-import.controller';
import { ProductImportService } from './product-import.service';
import { ProductExportController } from './product-export.controller';
import { ProductExportService } from './product-export.service';
import { RbacModule } from '../../rbac/rbac.module';

// Imports ProductsModule specifically to get ProductsService — every
// product write here goes through the real create() method, not a
// reimplementation. See bulk-upload.service.ts's header comment.
@Module({
  // StoresModule: StoreRelationsService, used by the dry run to report the same
  // shop <-> category/brand rule violations a real create() would raise.
  imports: [ProductsModule, StoresModule, RbacModule],
  // ProductImportController first: its fixed sub-paths (template, imports/...) must win over any wildcard route.
  controllers: [ProductImportController, ProductExportController, BulkUploadController],
  providers: [BulkUploadService, ProductImportService, ProductExportService],
})
export class BulkUploadModule {}
