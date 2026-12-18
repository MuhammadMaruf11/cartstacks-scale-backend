import {
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  UploadedFiles,
  Body,
  ParseFilePipeBuilder,
  HttpStatus,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiBearerAuth, ApiConsumes } from '@nestjs/swagger';
import { MediaService } from './media.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Role } from '@prisma/client';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { PermissionsService } from '../rbac/permissions.service';

// Multer-layer ceiling = media.maxFileSizeMb (same env var + 5 MB default as config/configuration.ts), so an
// oversized upload is rejected before it ever touches Cloudinary bandwidth — and raising MEDIA_MAX_FILE_SIZE_MB
// is no longer silently capped at 5 MB here. MediaService re-checks the size and the file's real content.
const MAX_UPLOAD_BYTES =
  (Number.parseInt(process.env.MEDIA_MAX_FILE_SIZE_MB || '5', 10) || 5) * 1024 * 1024;

const IMAGE_VALIDATOR = () =>
  new ParseFilePipeBuilder()
    .addFileTypeValidator({ fileType: /^image\/(jpeg|png|webp|avif|gif)$/ })
    .build({ errorHttpStatusCode: HttpStatus.UNPROCESSABLE_ENTITY });

// Every route below is gated by a granular media.* permission (enforced
// globally by PermissionsGuard) IN ADDITION to the class-level role check.
// Destructive actions are NOT available to every staff role by default — see
// DEFAULT_ROLE_PERMISSIONS in rbac/permission-catalog.ts.
@ApiTags('Media')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
@Controller('media')
export class MediaController {
  constructor(
    private readonly mediaService: MediaService,
    private readonly permissions: PermissionsService,
  ) {}

  // ---------------------------------------------------------------- uploads
  @Post('upload')
  @RequirePermissions('media.upload')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES } }))
  uploadOne(
    @UploadedFile(IMAGE_VALIDATOR()) file: Express.Multer.File,
    @Query('folder') folder?: string,
    @CurrentUser('id') userId?: string,
  ) {
    return this.mediaService.uploadOne(file, folder, userId);
  }

  @Post('upload-multiple')
  @RequirePermissions('media.upload')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FilesInterceptor('files', 10, { limits: { fileSize: MAX_UPLOAD_BYTES } }))
  uploadMany(
    @UploadedFiles() files: Express.Multer.File[],
    @Query('folder') folder?: string,
    @CurrentUser('id') userId?: string,
  ) {
    return this.mediaService.uploadMany(files, folder, userId);
  }

  // ------------------------------------------- Cloudinary asset management
  // Declared BEFORE ':id' so these two-segment paths are never shadowed.

  @Get('cloudinary/assets')
  @RequirePermissions('media.view')
  listCloudinary(
    @Query('q') q?: string,
    @Query('folder') folder?: string,
    @Query('format') format?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.mediaService.listCloudinary({ q, folder, format, cursor, limit: Number(limit) });
  }

  @Get('cloudinary/folders')
  @RequirePermissions('media.view')
  listCloudinaryFolders() {
    return this.mediaService.listCloudinaryFolders();
  }

  // publicId contains slashes, so it travels as a query parameter.
  @Get('cloudinary/asset')
  @RequirePermissions('media.view')
  getCloudinaryAsset(@Query('publicId') publicId: string) {
    return this.mediaService.getCloudinaryAsset(this.requirePublicId(publicId));
  }

  @Post('cloudinary/register')
  @RequirePermissions('media.update')
  registerCloudinaryAsset(
    @Query('publicId') publicId: string,
    @CurrentUser('id') userId?: string,
  ) {
    return this.mediaService.registerAsset(this.requirePublicId(publicId), userId);
  }

  @Post('cloudinary/replace')
  @RequirePermissions('media.update')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES } }))
  replaceCloudinaryAsset(
    @Query('publicId') publicId: string,
    @UploadedFile(IMAGE_VALIDATOR()) file: Express.Multer.File,
  ) {
    return this.mediaService.replaceAsset(this.requirePublicId(publicId), file);
  }

  @Delete('cloudinary/asset')
  @RequirePermissions('media.delete')
  async removeCloudinaryAsset(
    @Query('publicId') publicId: string,
    @Query('force') force?: string,
    @CurrentUser('id') userId?: string,
  ) {
    const wantsForce = force === 'true';
    await this.assertForceAllowed(wantsForce, userId);
    return this.mediaService.deleteAsset(this.requirePublicId(publicId), wantsForce);
  }

  // ------------------------------------------------------------- YouTube
  // PHASE 02 — validates a pasted YouTube link and reports whether the video is available. Declared BEFORE ':id'.
  // Usable by anyone who can browse media OR edit products (the product form's video field uses it), so a staff
  // role without media.view can still get the preview there.
  @Get('youtube/preview')
  @RequirePermissions('media.view', 'products.create', 'products.update')
  youtubePreview(@Query('url') url?: string) {
    return this.mediaService.previewYoutube(url);
  }

  // ------------------------------------------------ DB-record based (existing)
  @Get()
  @RequirePermissions('media.view')
  findAll(
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('folder') folder?: string,
    @Query('search') search?: string,
    @Query('format') format?: string,
  ) {
    return this.mediaService.findAll({ page, limit, folder, search, format });
  }

  @Get(':id')
  @RequirePermissions('media.view')
  findOne(@Param('id') id: string) {
    return this.mediaService.findOne(id);
  }

  @Delete(':id')
  @RequirePermissions('media.delete')
  async remove(
    @Param('id') id: string,
    @Query('force') force?: string,
    @CurrentUser('id') userId?: string,
  ) {
    const wantsForce = force === 'true';
    await this.assertForceAllowed(wantsForce, userId);
    return this.mediaService.remove(id, wantsForce);
  }

  // Forcing past the "still referenced" check needs its own, separately
  // grantable permission — media.delete alone is not enough.
  private async assertForceAllowed(wantsForce: boolean, userId?: string) {
    if (!wantsForce) return;
    const ok = userId
      ? await this.permissions.userHasPermission(userId, 'media.force_delete')
      : false;
    if (!ok) {
      throw new ForbiddenException(
        'PERMISSION_DENIED: media.force_delete is required to delete an asset that is still in use',
      );
    }
  }

  private requirePublicId(publicId?: string): string {
    const v = publicId?.trim();
    if (!v) throw new BadRequestException('publicId is required');
    return v;
  }
}
