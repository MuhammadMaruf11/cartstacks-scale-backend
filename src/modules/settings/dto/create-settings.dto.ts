import { IsString, IsNotEmpty, IsNotEmptyObject } from 'class-validator';

export class UpsertSettingDto {
  @IsString()
  @IsNotEmpty()
  key!: string;

  @IsNotEmptyObject({ nullable: false })
  value!: Record<string, unknown>;
}
