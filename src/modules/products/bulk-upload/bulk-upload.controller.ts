import {
  Controller,
  Post,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  Query,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiBearerAuth, ApiConsumes } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequireAllPermissions } from '../../../common/decorators/require-permissions.decorator';
import { Role } from '@prisma/client';
import { BulkUploadService } from './bulk-upload.service';

// Same 5 MB convention used by media.controller.ts and the products
// endpoints' text-field limit — a 500-row CSV of plain text is nowhere
// near this in practice; it exists as a sane ceiling, not a tuned limit.
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

@ApiTags('Products - Bulk Upload')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('products/bulk-upload')
export class BulkUploadController {
  constructor(private readonly bulkUploadService: BulkUploadService) {}

  // Admin/Staff only — same role gate as single-product create/update in
  // ProductsController.
  // P7 SECURITY FIX: this route only checked the ROLE. Single-product creation
  // additionally requires the `products.create` permission (ProductsController
  // POST /products), so a staff member whose role lacks it could still create
  // products through the CSV upload. Same permission now required here (the
  // dry-run preview included — it reveals catalogue/category data).
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  // PHASE 11B: the legacy create-only upload now needs the import permission too (products.create alone no longer
  // opens a bulk path, so Staff cannot bypass products.import).
  @RequireAllPermissions('products.create', 'products.import')
  @ApiConsumes('multipart/form-data')
  @Post()
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES } }),
  )
  async upload(
    @UploadedFile() file: { buffer: Buffer; originalname?: string } | undefined,
    // `?dryRun=true` validates and reports what WOULD happen (row-level
    // grouping, category/color/size resolution, duplicate SKU/slug checks)
    // without creating anything — the "preview" step the frontend calls
    // before committing.
    @Query('dryRun') dryRun?: string,
  ) {
    if (!file?.buffer) {
      throw new BadRequestException('No file uploaded — expected a CSV file under the "file" field.');
    }
    return this.bulkUploadService.process(file.buffer, dryRun === 'true');
  }
}
