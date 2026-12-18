import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { v2 as cloudinary, UploadApiResponse } from 'cloudinary';
import * as streamifier from 'streamifier';

/** A Cloudinary image asset as the Media Center sees it. */
export interface CloudinaryAsset {
  publicId: string;
  assetId?: string;
  url: string;
  secureUrl: string;
  /** small pre-transformed thumbnail for list views */
  thumbUrl: string;
  format?: string;
  width?: number;
  height?: number;
  bytes?: number;
  version?: number;
  /** folder as Cloudinary reports it (asset folder, else the public-id directory) */
  folder: string;
  filename: string;
  createdAt?: string;
}

export interface ListAssetsOptions {
  /** public-id prefixes to search within (already validated by the caller) */
  prefixes: string[];
  query?: string;
  format?: string;
  cursor?: string;
  limit: number;
}

export interface ListAssetsResult {
  assets: CloudinaryAsset[];
  nextCursor?: string;
  totalCount?: number;
  /** which Cloudinary API answered (the Admin API fallback cannot sort/search) */
  source: 'search' | 'admin';
}

export interface UploadResult {
  publicId: string;
  url: string;
  secureUrl: string;
  format?: string;
  width?: number;
  height?: number;
  bytes?: number;
}

@Injectable()
export class CloudinaryService {
  private readonly logger = new Logger(CloudinaryService.name);

  constructor(private readonly config: ConfigService) {
    cloudinary.config({
      cloud_name: this.config.get<string>('cloudinary.cloudName'),
      api_key: this.config.get<string>('cloudinary.apiKey'),
      api_secret: this.config.get<string>('cloudinary.apiSecret'),
      secure: true,
    });
  }

  /**
   * Uploads a buffer (from Multer memoryStorage) to Cloudinary.
   * folder e.g. 'products', 'banners', 'categories' — gets prefixed with
   * cloudinary.baseFolder so everything for this project sits together.
   */
  uploadBuffer(
    buffer: Buffer,
    folder: string,
    opts: { replacePublicId?: string } = {},
  ): Promise<UploadResult> {
    const baseFolder = this.config.get<string>('cloudinary.baseFolder');

    // Never leak provider details / secrets to the client: log server-side, reject with a generic 502.
    const fail = (err: unknown) => {
      this.logger.error(
        `Cloudinary upload failed: ${(err as { message?: string } | null)?.message ?? 'invalid provider response'}`,
      );
      return new BadGatewayException('Image upload failed. Please try again.');
    };

    return new Promise((resolve, reject) => {
      try {
        const uploadStream = cloudinary.uploader.upload_stream(
          {
            // Replacing keeps the SAME public id (so every URL already stored
            // in products/banners/... keeps resolving) and purges the CDN cache.
            ...(opts.replacePublicId
              ? {
                  public_id: opts.replacePublicId,
                  overwrite: true,
                  invalidate: true,
                }
              : { folder: `${baseFolder}/${folder}` }),
            resource_type: 'image',
            // Reasonable defaults for a product/banner image pipeline:
            // cap dimensions so a 20MB phone photo doesn't get stored raw,
            // auto format/quality lets Cloudinary serve webp/avif on the fly.
            transformation: [{ width: 2000, height: 2000, crop: 'limit' }],
          },
          (error, result?: UploadApiResponse) => {
            // A usable upload has BOTH a secure URL and a public id: without them nothing can be saved or deleted later.
            if (error || !result?.secure_url || !result?.public_id) {
              return reject(
                fail(error ?? new Error('missing secure_url or public_id')),
              );
            }
            resolve({
              publicId: result.public_id,
              url: result.url,
              secureUrl: result.secure_url,
              format: result.format,
              width: result.width,
              height: result.height,
              bytes: result.bytes,
            });
          },
        );
        uploadStream.on('error', (err) => reject(fail(err)));
        streamifier.createReadStream(buffer).pipe(uploadStream);
      } catch (err) {
        reject(fail(err));
      }
    });
  }

  /**
   * Deletes an image. Resolves with Cloudinary's verdict — 'ok' or
   * 'not found' (already gone; callers treat that as success so a retry after
   * a partial failure converges). Rejects on API/network errors.
   */
  async destroy(publicId: string): Promise<string> {
    const res = (await cloudinary.uploader.destroy(publicId, {
      resource_type: 'image',
      type: 'upload',
      invalidate: true,
    })) as { result?: string };
    return res?.result ?? 'error';
  }

  // -------------------------------------------------------------------------
  // MEDIA CENTER — account-level asset management (Admin/Search API).
  // All calls use the credentials configured above; the API secret never
  // leaves the backend.
  // -------------------------------------------------------------------------

  /** Escapes Search-API expression special characters in a literal. */
  private esc(v: string): string {
    return v.replace(/[+\-&|!(){}[\]^~*?\\:/"' ]/g, (c) => `\\${c}`);
  }

  private thumb(publicId: string, version?: number): string {
    return cloudinary.url(publicId, {
      secure: true,
      resource_type: 'image',
      type: 'upload',
      version,
      transformation: [{ width: 360, height: 360, crop: 'fill' }],
      fetch_format: 'auto',
      quality: 'auto',
    });
  }

  private toAsset(r: any): CloudinaryAsset {
    const publicId: string = r.public_id;
    const slash = publicId.lastIndexOf('/');
    const dir = slash >= 0 ? publicId.slice(0, slash) : '';
    return {
      publicId,
      assetId: r.asset_id,
      url: r.url,
      secureUrl: r.secure_url,
      thumbUrl: this.thumb(publicId, r.version),
      format: r.format,
      width: r.width,
      height: r.height,
      bytes: r.bytes,
      version: r.version,
      folder: r.asset_folder || r.folder || dir,
      filename: r.display_name || r.filename || publicId.slice(slash + 1),
      createdAt: r.created_at,
    };
  }

  /**
   * One page of image assets under the given prefixes. Cursor-based — never
   * loads the whole library. Uses the Search API (text search, newest first);
   * if the account/plan can't use it, falls back to the Admin API listing
   * (prefix browsing only; text/format filters are applied to that page).
   */
  async listAssets(opts: ListAssetsOptions): Promise<ListAssetsResult> {
    const scope = opts.prefixes.map((p) => `public_id:${this.esc(p)}/*`).join(' OR ');
    const parts = ['resource_type:image', 'type:upload', `(${scope})`];
    const term = opts.query?.trim().replace(/[^\p{L}\p{N}_\- ]/gu, '');
    if (term) {
      const t = this.esc(term);
      parts.push(`(filename:*${t}* OR public_id:*${t}* OR tags:${t})`);
    }
    if (opts.format) parts.push(`format:${this.esc(opts.format)}`);

    try {
      let search = cloudinary.search
        .expression(parts.join(' AND '))
        .sort_by('created_at', 'desc')
        .max_results(opts.limit);
      if (opts.cursor) search = search.next_cursor(opts.cursor);
      const res = await search.execute();
      return {
        assets: (res.resources ?? []).map((r: any) => this.toAsset(r)),
        nextCursor: res.next_cursor,
        totalCount: res.total_count,
        source: 'search',
      };
    } catch (err) {
      this.logger.warn(
        `Cloudinary Search API failed, falling back to Admin API: ${(err as any)?.message ?? err}`,
      );
    }

    // Admin API fallback: browse the first prefix only (it has no OR / sort).
    const res = await cloudinary.api.resources({
      resource_type: 'image',
      type: 'upload',
      prefix: `${opts.prefixes[0]}/`,
      max_results: opts.limit,
      ...(opts.cursor ? { next_cursor: opts.cursor } : {}),
    });
    let assets: CloudinaryAsset[] = (res.resources ?? []).map((r: any) =>
      this.toAsset(r),
    );
    const needle = opts.query?.trim().toLowerCase();
    if (needle) {
      assets = assets.filter((a) => a.publicId.toLowerCase().includes(needle));
    }
    if (opts.format) {
      assets = assets.filter(
        (a) => a.format?.toLowerCase() === opts.format!.toLowerCase(),
      );
    }
    return { assets, nextCursor: res.next_cursor, source: 'admin' };
  }

  /** Sub-folders directly under a prefix (empty when none / unsupported). */
  async listFolders(prefix: string): Promise<{ name: string; path: string }[]> {
    try {
      const res = await cloudinary.api.sub_folders(prefix, { max_results: 100 });
      return (res.folders ?? []).map((f: any) => ({ name: f.name, path: f.path }));
    } catch {
      return []; // folder doesn't exist (yet) or the API is unavailable
    }
  }

  /** Full details of one asset, or null when Cloudinary doesn't have it. */
  async getAsset(publicId: string): Promise<CloudinaryAsset | null> {
    try {
      const r = await cloudinary.api.resource(publicId, {
        resource_type: 'image',
        type: 'upload',
      });
      return this.toAsset(r);
    } catch (err: any) {
      if (err?.http_code === 404 || err?.error?.http_code === 404) return null;
      throw err;
    }
  }

  /**
   * Build an on-the-fly transformed URL without re-uploading, e.g. thumbnails
   * for admin list views: cloudinaryService.buildUrl(publicId, { width: 200 })
   */
  buildUrl(publicId: string, opts: { width?: number; height?: number } = {}): string {
    return cloudinary.url(publicId, {
      secure: true,
      fetch_format: 'auto',
      quality: 'auto',
      width: opts.width,
      height: opts.height,
      crop: opts.width || opts.height ? 'fill' : undefined,
    });
  }
}
