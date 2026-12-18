import { IsString, IsNotEmpty } from 'class-validator';

export class CreatePolicyDto {
  @IsString()
  @IsNotEmpty()
  type!: string;

  @IsString()
  @IsNotEmpty()
  content!: string;
}
