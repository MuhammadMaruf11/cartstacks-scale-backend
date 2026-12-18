import { Module } from '@nestjs/common';
import { AccountingController } from './accounting.controller';
import { AccountingService } from './accounting.service';
import { ExpensesService } from './expenses.service';

@Module({
  controllers: [AccountingController],
  providers: [AccountingService, ExpensesService],
  exports: [AccountingService],
})
export class AccountingModule {}
