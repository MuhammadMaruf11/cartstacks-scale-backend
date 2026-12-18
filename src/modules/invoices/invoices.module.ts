import { Module } from '@nestjs/common';
import { InvoicesService } from './invoices.service';
import { InvoicesController } from './invoices.controller';
import { InvoiceDownloadController } from './invoice-download.controller';
import { InvoiceDocumentService } from './invoice-document.service';
import { RbacModule } from '../rbac/rbac.module';

@Module({
  imports: [RbacModule], // AuditLogService (12C-A-F3)
  controllers: [InvoicesController, InvoiceDownloadController],
  providers: [InvoicesService, InvoiceDocumentService],
  exports: [InvoicesService, InvoiceDocumentService],
})
export class InvoicesModule {}
