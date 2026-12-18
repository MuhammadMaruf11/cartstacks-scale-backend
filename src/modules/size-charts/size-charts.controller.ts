/* eslint-disable @typescript-eslint/no-unsafe-argument */
import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { SizeChartsService } from './size-charts.service';
import { CreateSizeChartDto } from './dto/create-size-charts.dto';
import { UpdateSizeChartDto } from './dto/update-size-charts.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '@prisma/client';

// P6: 5 MB cap, matching the media center (multer had NO limit here).
const IMAGE_UPLOAD = { limits: { fileSize: 5 * 1024 * 1024 } };

@ApiTags('SizeCharts')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('size-charts')
export class SizeChartsController {
  constructor(private readonly sizeChartsService: SizeChartsService) {}

  // P6 SECURITY: these writes only required a login, so any registered
  // CUSTOMER could create/modify/delete size charts shown on product pages.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @Post()
  @UseInterceptors(FileInterceptor('image', IMAGE_UPLOAD))
  create(@Body() dto: CreateSizeChartDto, @UploadedFile() file?: any) {
    return this.sizeChartsService.create(dto, file);
  }

  @Get()
  findAll(
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('search') search?: string,
  ) {
    return this.sizeChartsService.findAll({ page, limit, search });
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.sizeChartsService.findOne(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @Patch(':id')
  @UseInterceptors(FileInterceptor('image', IMAGE_UPLOAD))
  update(
    @Param('id') id: string,
    @Body() dto: UpdateSizeChartDto,
    @UploadedFile() file?: any,
  ) {
    return this.sizeChartsService.update(id, dto, file);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.sizeChartsService.remove(id);
  }
}
