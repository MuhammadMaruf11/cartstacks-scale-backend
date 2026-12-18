import { Module } from '@nestjs/common';
import { InvoicesModule } from '../invoices.module';
import { InvoiceExportModule } from '../export/invoice-export.module';
import { RbacModule } from '../../rbac/rbac.module';
import { EmailModule } from '../../email/email.module';
import { InvoiceSendController } from './invoice-send.controller';
import { InvoiceSendService } from './invoice-send.service';

@Module({
  imports: [InvoicesModule, InvoiceExportModule, RbacModule, EmailModule],
  controllers: [InvoiceSendController],
  providers: [InvoiceSendService],
})
export class InvoiceSendModule {}
