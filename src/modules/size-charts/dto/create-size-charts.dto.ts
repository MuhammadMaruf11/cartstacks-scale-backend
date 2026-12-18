import { IsString, IsNotEmpty, IsOptional, IsBoolean } from 'class-validator';
import { Transform } from 'class-transformer';

export class CreateSizeChartDto {
  @IsString()
  @IsNotEmpty()
  title!: string;

  @IsOptional()
  metadata?: any;

  @IsBoolean()
  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  isActive?: boolean;
}
