import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';

export class SyncCartLineDto {
  @IsString()
  @MaxLength(64)
  productId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  productVariationId?: string;

  @IsInt()
  @Min(1)
  @Max(999)
  quantity!: number;
}

export class SyncCartDto {
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => SyncCartLineDto)
  items!: SyncCartLineDto[];
}

export class RecoveryTokenDto {
  @IsString()
  @MaxLength(100)
  token!: string;
}
