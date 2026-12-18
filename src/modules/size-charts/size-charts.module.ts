import { Module } from '@nestjs/common';
import { SizeChartsService } from './size-charts.service';
import { SizeChartsController } from './size-charts.controller';
import { PrismaModule } from '../../prisma/prisma.module';
import { CloudinaryModule } from 'src/common/modules/cloudinary.module';

@Module({
  imports: [PrismaModule, CloudinaryModule],
  controllers: [SizeChartsController],
  providers: [SizeChartsService],
})
export class SizeChartsModule {}
