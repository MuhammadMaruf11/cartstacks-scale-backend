import { Module } from '@nestjs/common';
import { OrdersModule } from '../orders.module';
import { RbacModule } from '../../rbac/rbac.module';
import { OrderPdfExportController } from './order-pdf-export.controller';
import { OrderPdfExportService } from './order-pdf-export.service';

@Module({
  imports: [OrdersModule, RbacModule],
  controllers: [OrderPdfExportController],
  providers: [OrderPdfExportService],
})
export class OrderPdfExportModule {}
