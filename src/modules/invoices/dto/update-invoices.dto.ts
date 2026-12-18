import { IsOptional, IsString, IsUrl, MaxLength } from 'class-validator';

// Only the stored PDF link is editable. An issued invoice's number, order and
// snapshot are immutable (P6 verified UpdateInvoiceDto is already narrowed;
// the URL is additionally validated so a javascript:/data: link cannot be stored).
export class UpdateInvoiceDto {
  @IsString()
  @IsOptional()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(500)
  pdfUrl?: string;
}
