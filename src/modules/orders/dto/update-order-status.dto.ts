import { IsEnum, IsIn } from 'class-validator';
import { OrderStatus } from '@prisma/client';

export class UpdateOrderStatusDto {
  @IsEnum(OrderStatus)
  status!: OrderStatus;
}

export class UpdateFailedDeliveryStatusDto {
  @IsIn(['PENDING', 'RECEIVED'])
  status!: 'PENDING' | 'RECEIVED';
}
