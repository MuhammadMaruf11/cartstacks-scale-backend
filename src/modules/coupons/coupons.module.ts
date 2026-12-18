import { Module } from '@nestjs/common';
import { CouponsService } from './coupons.service';
import { CouponsController } from './coupons.controller';
import { CustomerCouponService } from './customer-coupon.service';

@Module({
  controllers: [CouponsController],
  providers: [CouponsService, CustomerCouponService],
  exports: [CouponsService, CustomerCouponService],
})
export class CouponsModule {}
