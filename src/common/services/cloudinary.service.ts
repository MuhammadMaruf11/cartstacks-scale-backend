/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/prefer-promise-reject-errors */
import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { v2 as cloudinary } from 'cloudinary';
import { ConfigService } from '@nestjs/config';
import { sniffImage } from '../utils/image-sniff.util';

// Same accepted formats as the Media Center upload endpoint
// (jpeg, png, webp, avif, gif) — checked against the file's real bytes, not
// the client-supplied Content-Type / file name.
function isGifOrAvif(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  const head = buf.subarray(0, 6).toString('ascii');
  if (head === 'GIF87a' || head === 'GIF89a') return true;
  const brand = buf.subarray(8, 12).toString('ascii');
  return (
    buf.subarray(4, 8).toString('ascii') === 'ftyp' &&
    (brand === 'avif' || brand === 'avis')
  );
}

export interface UploadedImage {
  url: string;
  publicId: string;
}

@Injectable()
export class CloudinaryService {
  private readonly logger = new Logger(CloudinaryService.name);

  constructor(private configService: ConfigService) {
    cloudinary.config({
      cloud_name: this.configService.get('CLOUDINARY_CLOUD_NAME'),
      api_key: this.configService.get('CLOUDINARY_API_KEY'),
      api_secret: this.configService.get('CLOUDINARY_API_SECRET'),
    });
  }

  // Folder convention (shared with the Media Center / MediaStorage service):
  // everything lives under CLOUDINARY_BASE_FOLDER, e.g. "<base>/products".
  // `folder` is relative to that base. Previously this defaulted to a
  // hardcoded 'ecommerce/size-charts' for every caller (so product images
  // landed in a size-charts folder) and ignored the configured base folder.
  /**
   * Rejects a file that is missing, empty, over the configured size limit
   * (media.maxFileSizeMb, default 5 MB — the same limit the Media Center uses)
   * or is not really a JPEG/PNG/WebP/AVIF/GIF image. Throws a 400 with a
   * readable message; nothing is sent to Cloudinary.
   */
  assertValidImage(file: any): void {
    const buf: Buffer | undefined = file?.buffer;
    if (!buf || !buf.length) {
      throw new BadRequestException('The uploaded image is empty or unreadable');
    }
    const maxMb = Number(this.configService.get('media.maxFileSizeMb')) || 5;
    if (buf.length > maxMb * 1024 * 1024) {
      throw new BadRequestException(`Image must be ${maxMb} MB or smaller`);
    }
    if (!sniffImage(buf) && !isGifOrAvif(buf)) {
      throw new BadRequestException(
        'Only JPEG, PNG, WebP, AVIF or GIF images are allowed',
      );
    }
  }

  /** Validates every file up front so a bad file never leaves earlier ones orphaned. */
  assertValidImages(files: any[] | undefined | null): void {
    (files ?? []).forEach((f) => f && this.assertValidImage(f));
  }

  async uploadImage(file: any, folder = 'misc'): Promise<string> {
    return (await this.uploadImageDetailed(file, folder)).url;
  }

  /**
   * Same upload as uploadImage(), but also returns Cloudinary's public_id so a
   * caller that later fails can remove exactly the asset THIS call created
   * (see deleteUploadedImages). Folder, limits and URL are identical.
   */
  async uploadImageDetailed(
    file: any,
    folder = 'misc',
  ): Promise<UploadedImage> {
    this.assertValidImage(file);
    const base =
      this.configService.get<string>('cloudinary.baseFolder') ||
      this.configService.get<string>('CLOUDINARY_BASE_FOLDER') ||
      'ecommerce';
    const target = `${base}/${folder}`.replace(/\/{2,}/g, '/');
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        { folder: target },
        (error, result) => {
          // Never leak Cloudinary internals to the client, and never resolve
          // an empty URL (it would be saved as the image reference).
          if (error || !result?.secure_url) {
            this.logger.error('Cloudinary upload failed', error as any);
            return reject(
              new BadGatewayException(
                'Image upload failed. Please try again.',
              ),
            );
          }
          resolve({
            url: result.secure_url,
            publicId:
              typeof result.public_id === 'string' ? result.public_id : '',
          });
        },
      );
      uploadStream.end(file.buffer);
    });
  }

  /**
   * Best-effort removal of assets that a failed request itself uploaded.
   * Callers must pass ONLY public_ids returned by uploadImageDetailed() in the
   * same request — never an existing or reused asset. Never throws: a cleanup
   * failure is logged (with the id, so it can be removed by hand) and must not
   * mask the original error.
   */
  async deleteUploadedImages(publicIds: string[]): Promise<void> {
    const ids = [...new Set(publicIds.filter((id) => !!id))];
    if (ids.length === 0) return;
    const results = await Promise.allSettled(
      ids.map((id) => cloudinary.uploader.destroy(id, { invalidate: true })),
    );
    results.forEach((r, i) => {
      const outcome = r.status === 'fulfilled' ? (r.value as any)?.result : null;
      if (r.status === 'rejected' || (outcome !== 'ok' && outcome !== 'not found')) {
        this.logger.error(
          `Could not remove orphaned Cloudinary asset "${ids[i]}" after a failed request`,
          r.status === 'rejected' ? (r.reason as any) : String(outcome),
        );
      }
    });
  }
}
