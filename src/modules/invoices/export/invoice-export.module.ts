import { Module } from '@nestjs/common';
import { InvoicesModule } from '../invoices.module';
import { OrdersModule } from '../../orders/orders.module';
import { RbacModule } from '../../rbac/rbac.module';
import { InvoiceExportController } from './invoice-export.controller';
import { InvoiceExportService } from './invoice-export.service';

@Module({
  imports: [InvoicesModule, OrdersModule, RbacModule],
  controllers: [InvoiceExportController],
  providers: [InvoiceExportService],
  exports: [InvoiceExportService],
})
export class InvoiceExportModule {}
