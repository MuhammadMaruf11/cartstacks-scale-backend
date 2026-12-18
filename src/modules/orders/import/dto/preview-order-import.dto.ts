import { IsOptional, IsString, MaxLength } from 'class-validator';

// Multipart text fields that accompany the uploaded file.
export class PreviewOrderImportDto {
  @IsString()
  @MaxLength(60)
  adapter!: string;

  // Required by the generic template (validated again in the service); ignored by adapters with a fixed source.
  @IsOptional()
  @IsString()
  @MaxLength(60)
  sourceName?: string;
}
