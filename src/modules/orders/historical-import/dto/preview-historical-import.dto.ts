import { IsOptional, IsString, MaxLength } from 'class-validator';

// Multipart text field that accompanies the uploaded file: the import options as a JSON string (validated strictly in the service).
export class PreviewHistoricalImportDto {
  @IsOptional()
  @IsString()
  @MaxLength(200_000)
  options?: string;
}
