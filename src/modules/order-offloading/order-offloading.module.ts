import { Module } from '@nestjs/common';
import { RbacModule } from '../rbac/rbac.module';
import { OrderOffloadingController } from './order-offloading.controller';
import { OrderOffloadingScheduler } from './order-offloading.scheduler';
import { OrderOffloadingService } from './order-offloading.service';

@Module({
  imports: [RbacModule],
  controllers: [OrderOffloadingController],
  providers: [OrderOffloadingService, OrderOffloadingScheduler],
})
export class OrderOffloadingModule {}
