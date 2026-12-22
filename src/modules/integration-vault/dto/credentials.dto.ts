import { IsNotEmptyObject, IsObject, IsString, MaxLength, MinLength } from 'class-validator';

export class SetCredentialsDto {
  /** { "<credential field>": "<new value>" | null }  - fields that are not listed keep their stored value. */
  @IsObject()
  @IsNotEmptyObject()
  fields!: Record<string, string | null>;
}

export class RotateCredentialDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  field!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(2048)
  value!: string;
}
