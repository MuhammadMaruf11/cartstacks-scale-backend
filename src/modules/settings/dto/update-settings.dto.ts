import { IsNotEmptyObject } from 'class-validator';

export class UpdateSettingDto {
  @IsNotEmptyObject({ nullable: false })
  value!: Record<string, unknown>;
}
