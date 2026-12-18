import { IsString, IsNotEmpty, IsInt, Min, Max, Matches } from 'class-validator';
import { Type } from 'class-transformer';

export class UpdateCartItemDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/^[A-Za-z0-9_-]{16,64}$/, { message: 'sessionId must be 16-64 URL-safe characters' })
  sessionId!: string;

  @IsString()
  @IsNotEmpty()
  itemId!: string;

  // 0 is intentionally still allowed (see CartService.updateItem) —
  // that's how a client removes a line item through this same endpoint.
  // Same reasonable upper bound as AddCartItemDto — see that file.
  @IsInt()
  @Min(0)
  @Max(999)
  @Type(() => Number)
  quantity!: number;
}
