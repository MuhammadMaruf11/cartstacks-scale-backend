import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { PRINT_DOCUMENT_TYPES, PRINT_MAX_ORDERS } from '../print-rules.util';
import type { PrintDocumentType } from '../print-rules.util';

// PHASE 12C-A - request body of POST /print/check and POST /print/documents. Explicit order ids only, bounded.
export class PrintDocumentsDto {
  @IsIn([...PRINT_DOCUMENT_TYPES], {
    message: `documentType must be one of ${PRINT_DOCUMENT_TYPES.join(', ')}`,
  })
  documentType!: PrintDocumentType;

  @IsArray()
  @ArrayMinSize(1, { message: 'Select at least one order' })
  @ArrayMaxSize(PRINT_MAX_ORDERS, {
    message: `At most ${PRINT_MAX_ORDERS} orders can be printed at once`,
  })
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(64, { each: true })
  orderIds!: string[];

  // PHASE 12CB - which template / paper to render. All optional: omitted = the document type's default template and paper.
  @IsOptional()
  @IsString()
  @MaxLength(40)
  templateId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  paper?: string;

  /** only for paper CUSTOM (label templates): size in millimetres, bounds checked by resolveTemplate() */
  @IsOptional()
  @IsNumber()
  customWidthMm?: number;

  @IsOptional()
  @IsNumber()
  customHeightMm?: number;
}
