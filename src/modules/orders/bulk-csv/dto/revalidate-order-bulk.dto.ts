import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsInt, IsOptional, IsString, MaxLength, Min, ValidateNested } from 'class-validator';

export class BulkCellEditDto {
  @IsInt()
  @Min(1)
  rowNumber!: number;

  @IsString()
  @MaxLength(60)
  field!: string;

  @IsString()
  @MaxLength(8192)
  value!: string;
}

export class RevalidateOrderBulkDto {
  /** The revision of the preview the user was looking at; a stale editor is refused (409). */
  @IsInt()
  @Min(1)
  revision!: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(300)
  @ValidateNested({ each: true })
  @Type(() => BulkCellEditDto)
  edits?: BulkCellEditDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(300)
  @IsInt({ each: true })
  @Min(1, { each: true })
  removeRows?: number[];
}
