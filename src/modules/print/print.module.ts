import { Module } from '@nestjs/common';
import { InvoicesModule } from '../invoices/invoices.module';
import { PrintController } from './print.controller';
import { PrintService } from './print.service';
import { RbacModule } from '../rbac/rbac.module';

@Module({
  imports: [InvoicesModule, RbacModule],
  controllers: [PrintController],
  providers: [PrintService],
})
export class PrintModule {}
