import { IsOptional, IsString, MaxLength } from 'class-validator';

// PHASE 11CC — optional reason recorded with a soft delete (kept on the order and in its history).
export class DeleteOrderDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
