import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
  ParseUUIDPipe,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { once } from 'events';
import type { Response } from 'express';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AccountingService } from './accounting.service';
import { ExpensesService } from './expenses.service';
import {
  CollectionsQueryDto,
  ExpensesQueryDto,
  ExportQueryDto,
  PeriodQueryDto,
  TransactionsQueryDto,
} from './dto/accounting-query.dto';
import {
  CreateExpenseDto,
  UpdateExpenseDto,
  VoidExpenseDto,
} from './dto/expense.dto';
import { EXPENSE_CATEGORIES, EXPENSE_METHODS } from './expense.constants';
import { resolvePeriod } from './accounting-period.util';

// Authorization is enforced HERE, on the server, per endpoint (the admin UI only
// hides buttons). Roles() = admin-tier account; RequirePermissions() = granular key.
@ApiTags('Accounting')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@Controller('accounting')
export class AccountingController {
  constructor(
    private readonly accounting: AccountingService,
    private readonly expenses: ExpensesService,
  ) {}

  @Get('meta')
  @RequirePermissions('accounting.view')
  meta() {
    return {
      expenseCategories: EXPENSE_CATEGORIES,
      expenseMethods: EXPENSE_METHODS,
      timezone: 'Asia/Dhaka',
    };
  }

  @Get('summary')
  @RequirePermissions('accounting.view')
  summary(@Query() q: PeriodQueryDto) {
    return this.accounting.summary(q.from, q.to);
  }

  @Get('sales')
  @RequirePermissions('accounting.view')
  sales(@Query() q: PeriodQueryDto) {
    return this.accounting.sales(q.from, q.to);
  }

  @Get('collections')
  @RequirePermissions('accounting.view')
  collections(@Query() q: CollectionsQueryDto) {
    return this.accounting.collections(q);
  }

  @Get('transactions')
  @RequirePermissions('accounting.view')
  transactions(@Query() q: TransactionsQueryDto) {
    return this.accounting.transactions(q);
  }

  @Get('cash-bank')
  @RequirePermissions('accounting.view')
  cashBank(@Query() q: PeriodQueryDto) {
    return this.accounting.cashBank(q.from, q.to);
  }

  // ---- expenses
  @Get('expenses')
  @RequirePermissions('accounting.view')
  listExpenses(@Query() q: ExpensesQueryDto) {
    return this.expenses.list(q);
  }

  @Post('expenses')
  @RequirePermissions('accounting.expenses.create')
  createExpense(
    @Body() dto: CreateExpenseDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.expenses.create(dto, actorId);
  }

  @Patch('expenses/:id')
  @RequirePermissions('accounting.expenses.update')
  updateExpense(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateExpenseDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.expenses.update(id, dto, actorId);
  }

  @Post('expenses/:id/void')
  @RequirePermissions('accounting.expenses.void')
  voidExpense(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidExpenseDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.expenses.void(id, dto, actorId);
  }

  // ---- CSV export: same filters as the visible list, separate permission.
  // Uses @Res() (like the invoice PDF routes) so the global { success, data }
  // response envelope is NOT applied to the file; validation runs before the
  // first byte so a refused export is an ordinary JSON error.
  @Get('export/:dataset')
  @RequirePermissions('accounting.export')
  async export(
    @Param('dataset') dataset: string,
    @Query() q: ExportQueryDto,
    @Res() res: Response,
  ) {
    if (
      dataset !== 'transactions' &&
      dataset !== 'expenses' &&
      dataset !== 'orders'
    ) {
      throw new BadRequestException(
        'dataset must be transactions, expenses or orders',
      );
    }
    const p = resolvePeriod(q.from, q.to);
    await this.accounting.assertExportable(dataset, q);
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="cartstacks-scale-${dataset}-${p.fromDate}_${p.toDate}.csv"`,
      'Cache-Control': 'no-store',
    });
    try {
      for await (const chunk of this.accounting.exportCsv(dataset, q)) {
        if (!res.write(chunk)) await once(res, 'drain'); // respect backpressure
      }
      res.end();
    } catch (err) {
      res.destroy(err as Error); // headers are already out: abort instead of sending a truncated "complete" file
    }
  }
}
