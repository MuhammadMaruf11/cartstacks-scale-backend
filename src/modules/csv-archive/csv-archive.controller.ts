import { Body, Controller, Get, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { ArchiveListQueryDto, ArchiveOrdersQueryDto, CreateArchiveDto, PreviewArchiveDto } from './dto/csv-archive.dto';
import { CsvArchiveService } from './csv-archive.service';

// Authorization is enforced on the server: signed-in admin-tier account + the dedicated `orders.csv_archive` key (sensitive:
// archives hold customer data, so Staff does not get it by default). The global guards run too; the explicit JwtAuthGuard is belt and braces.
@ApiTags('Order CSV archive')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@Controller('csv-archive')
export class CsvArchiveController {
  constructor(private readonly svc: CsvArchiveService) {}

  @Get('overview') @RequirePermissions('orders.csv_archive')
  overview() { return this.svc.overview(); }

  @Get('orders') @RequirePermissions('orders.csv_archive')
  orders(@Query() q: ArchiveOrdersQueryDto) { return this.svc.listOrders(q); }

  @Post('preview') @RequirePermissions('orders.csv_archive')
  preview(@Body() dto: PreviewArchiveDto) { return this.svc.preview(dto.selection); }

  @Post('archives') @RequirePermissions('orders.csv_archive')
  create(@Body() dto: CreateArchiveDto, @CurrentUser('id') actorId: string) { return this.svc.create(dto, actorId); }

  @Get('archives') @RequirePermissions('orders.csv_archive')
  list(@Query() q: ArchiveListQueryDto) { return this.svc.list(q.page, q.limit); }

  @Get('archives/:code') @RequirePermissions('orders.csv_archive')
  get(@Param('code') code: string) { return this.svc.get(code); }

  @Get('archives/:code/download') @RequirePermissions('orders.csv_archive')
  async download(@Param('code') code: string, @CurrentUser('id') actorId: string, @Res() res: Response) {
    const d = await this.svc.download(code, actorId);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', String(d.bytes));
    res.setHeader('Content-Disposition', `attachment; filename="${d.fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    d.stream.on('error', () => res.destroy());
    d.stream.pipe(res);
  }
}
