import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CloudinaryAsset,
  CloudinaryService,
} from '../../media-storage/cloudinary.service';
import { SniffedUploadImage, sniffUploadImage } from '../../common/utils/image-sniff.util';
import { checkVideoUrl, YouTubeVideo } from '../../common/utils/youtube.util';

// Shown in error messages only — the real gate is the file's own bytes (see validateFile).
const ALLOWED_FORMATS_LABEL = 'JPEG, PNG, WebP, AVIF or GIF';

// PHASE 02: how long a YouTube availability answer is reused, and how many answers are kept in memory.
const YT_CACHE_TTL_MS = 10 * 60 * 1000;
const YT_CACHE_MAX = 500;
const YT_TIMEOUT_MS = 4000;

export type YouTubeAvailability = 'available' | 'unavailable' | 'embedding_disabled' | 'unknown';

const MAX_PAGE_SIZE = 60;

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinary: CloudinaryService,
    private readonly config: ConfigService,
  ) {}

  // Overridable seam (tests replace it); the only outbound request this service makes besides Cloudinary.
  protected httpFetch: (url: string, init?: Record<string, unknown>) => Promise<{
    status: number;
    json: () => Promise<unknown>;
  }> = (url, init) => fetch(url, init as RequestInit);
  private readonly ytCache = new Map<string, { at: number; value: Record<string, unknown> }>();

  async uploadOne(file: Express.Multer.File, folder = 'misc', userId?: string) {
    const sniffed = this.validateFile(file);
    const safeFolder = this.sanitizeFolder(folder);

    const result = await this.cloudinary.uploadBuffer(file.buffer, safeFolder);

    try {
      return await this.prisma.media.create({
        data: {
          provider: 'cloudinary',
          publicId: result.publicId,
          url: result.url,
          secureUrl: result.secureUrl,
          format: result.format,
          width: result.width,
          height: result.height,
          bytes: result.bytes,
          fileName: this.safeFileName(file.originalname),
          // the type the BYTES say, never the client-supplied Content-Type
          mimeType: sniffed.mime,
          sizeBytes: file.buffer.length,
          folder: safeFolder,
          uploadedById: userId,
        },
      });
    } catch (err) {
      // Cloudinary has the file but we couldn't record it: remove the orphan
      // so the two stay consistent (best effort — if THIS fails too the asset
      // simply shows up as "not registered" in the Media Center).
      this.logger.error(
        `Media record creation failed for ${result.publicId}; removing the uploaded asset`,
        err as Error,
      );
      await this.cloudinary.destroy(result.publicId).catch(() => undefined);
      throw err;
    }
  }

  /**
   * All-or-nothing: every file is validated up front, and if any upload still fails the files THIS request already
   * stored (Cloudinary asset + Media record) are removed again, so a failed batch never leaves orphans behind.
   */
  async uploadMany(files: Express.Multer.File[], folder = 'misc', userId?: string) {
    if (!files || files.length === 0) throw new BadRequestException('No files uploaded');
    files.forEach((f) => this.validateFile(f));

    const settled = await Promise.allSettled(files.map((f) => this.uploadOne(f, folder, userId)));
    const failure = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (!failure) {
      return (settled as PromiseFulfilledResult<Awaited<ReturnType<MediaService['uploadOne']>>>[]).map(
        (r) => r.value,
      );
    }

    const created = settled
      .filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<MediaService['uploadOne']>>> => r.status === 'fulfilled')
      .map((r) => r.value);
    await Promise.allSettled(
      created.map(async (m) => {
        try {
          if (m.publicId) {
            const verdict = await this.cloudinary.destroy(m.publicId);
            if (verdict !== 'ok' && verdict !== 'not found') {
              throw new Error(`Cloudinary verdict ${verdict}`);
            }
          }
          await this.prisma.media.deleteMany({ where: { id: m.id } });
        } catch (err) {
          // keep the record so the asset stays visible/removable in the Media Center instead of becoming invisible
          this.logger.error(
            `Batch upload rollback could not remove ${m.publicId ?? m.id}: ${(err as Error)?.message}`,
          );
        }
      }),
    );
    throw failure.reason;
  }

  async findAll(params?: {
    page?: number;
    limit?: number;
    folder?: string;
    search?: string;
    format?: string;
  }) {
    // non-numeric / zero / negative values fall back to the defaults (page 1, 20 per page); max 100 per page
    const rawPage = Math.floor(Number(params?.page));
    const rawLimit = Math.floor(Number(params?.limit));
    const page = rawPage > 0 ? rawPage : 1;
    const limit = rawLimit > 0 ? Math.min(100, rawLimit) : 20;
    const search = typeof params?.search === 'string' ? params.search.trim().slice(0, 100) : '';
    const format = typeof params?.format === 'string' ? params.format.trim().toLowerCase() : '';
    if (format && !/^[a-z0-9]{2,5}$/.test(format)) throw new BadRequestException('Invalid format filter');
    const where: any = {
      ...(params?.folder && { folder: params.folder }),
      ...(format && { format }),
      // Search over the metadata this schema actually has (folder/fileName/
      // format) — there's no admin-entered title/alt-text/tag field on
      // Media to search, so this is the practical ceiling of "search" here.
      ...(search && {
        OR: [
          { fileName: { contains: search, mode: 'insensitive' } },
          { folder: { contains: search, mode: 'insensitive' } },
          { format: { contains: search, mode: 'insensitive' } },
        ],
      }),
    };

    const [data, total] = await Promise.all([
      this.prisma.media.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.media.count({ where }),
    ]);

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(id: string) {
    const media = await this.prisma.media.findUnique({ where: { id } });
    if (!media) throw new NotFoundException('Media not found');
    return media;
  }

  /**
   * DB-record based delete (kept for the existing `DELETE /media/:id`).
   * Delegates to the same safe routine as the Cloudinary-level delete.
   */
  async remove(id: string, force = false) {
    const media = await this.findOne(id);

    if (media.provider === 'cloudinary' && media.publicId) {
      // The record exists, so this asset is ours: skip the folder-scope check.
      return this.deleteAsset(media.publicId, force, true);
    }

    // Non-Cloudinary (legacy/local) record: only the row can be removed.
    const references = await this.findReferences(media.secureUrl ?? media.url);
    if (references.length > 0 && !force) this.throwInUse(references);
    await this.prisma.media.delete({ where: { id } });
    return { deleted: true, cloudinary: 'n/a', databaseCleanup: 'removed', references };
  }

  // ===========================================================================
  // MEDIA CENTER — Cloudinary-backed asset management
  // ===========================================================================

  /** Folders (public-id prefixes) this Media Center may touch. */
  get prefixes(): string[] {
    const list = this.config.get<string[]>('cloudinary.mediaPrefixes');
    if (list?.length) return list;
    return [this.config.get<string>('cloudinary.baseFolder') || 'ecommerce'];
  }

  private isManaged(publicId: string): boolean {
    if (!publicId || publicId.includes('..')) return false;
    return this.prefixes.some((p) => publicId.startsWith(`${p}/`));
  }

  private assertManaged(publicId: string) {
    if (!this.isManaged(publicId)) {
      throw new BadRequestException(
        'This asset is outside the folders managed by the Media Center.',
      );
    }
  }

  /** One page of Cloudinary assets, each flagged registered / not registered. */
  async listCloudinary(params: {
    q?: string;
    folder?: string;
    format?: string;
    cursor?: string;
    limit?: number;
  }) {
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(params.limit) || 24));

    let prefixes = this.prefixes;
    if (params.folder) {
      const folder = params.folder.replace(/^\/+|\/+$/g, '');
      if (!this.isManaged(`${folder}/x`)) {
        throw new BadRequestException('That folder is not managed by the Media Center.');
      }
      prefixes = [folder];
    }

    const format = params.format?.toLowerCase();
    if (format && !/^[a-z0-9]{2,5}$/.test(format)) {
      throw new BadRequestException('Invalid format filter');
    }

    let result;
    try {
      result = await this.cloudinary.listAssets({
        prefixes,
        query: params.q,
        format,
        cursor: params.cursor,
        limit,
      });
    } catch (err) {
      this.logger.error('Cloudinary listing failed', err as Error);
      throw new BadGatewayException(
        'Could not load assets from Cloudinary. Check the Cloudinary credentials and try again.',
      );
    }

    const registered = await this.registeredMap(result.assets.map((a) => a.publicId));
    return {
      data: result.assets.map((a) => this.withRegistration(a, registered)),
      meta: {
        limit,
        nextCursor: result.nextCursor ?? null,
        totalCount: result.totalCount ?? null,
        source: result.source,
      },
    };
  }

  /** Managed folders (base + legacy) and their direct sub-folders, for the filter. */
  async listCloudinaryFolders() {
    const out: { path: string; name: string; depth: number }[] = [];
    for (const prefix of this.prefixes) {
      out.push({ path: prefix, name: prefix, depth: 0 });
      const subs = await this.cloudinary.listFolders(prefix);
      for (const f of subs) out.push({ path: f.path, name: f.name, depth: 1 });
    }
    return { data: out };
  }

  /** Details of one asset: Cloudinary data + registration + where it's used. */
  async getCloudinaryAsset(publicId: string) {
    this.assertManaged(publicId);
    const asset = await this.cloudinary.getAsset(publicId).catch((err) => {
      this.logger.error(`Cloudinary lookup failed for ${publicId}`, err as Error);
      throw new BadGatewayException('Could not load this asset from Cloudinary.');
    });
    const media = await this.prisma.media.findUnique({ where: { publicId } });
    if (!asset) {
      // Gone from Cloudinary but still recorded here — surface the drift.
      if (media) return { data: { missingInCloudinary: true, registered: true, mediaId: media.id, publicId } };
      throw new NotFoundException('Asset not found in Cloudinary');
    }
    const references = await this.findReferences(publicId);
    return {
      data: {
        ...asset,
        registered: !!media,
        mediaId: media?.id ?? null,
        references,
      },
    };
  }

  /** Records an existing Cloudinary asset in the Media table. */
  async registerAsset(publicId: string, userId?: string) {
    this.assertManaged(publicId);
    const existing = await this.prisma.media.findUnique({ where: { publicId } });
    if (existing) return existing;

    const asset = await this.cloudinary.getAsset(publicId).catch(() => {
      throw new BadGatewayException('Could not load this asset from Cloudinary.');
    });
    if (!asset) throw new NotFoundException('Asset not found in Cloudinary');

    try {
      return await this.prisma.media.create({
        data: {
          provider: 'cloudinary',
          publicId: asset.publicId,
          url: asset.url,
          secureUrl: asset.secureUrl,
          format: asset.format,
          width: asset.width,
          height: asset.height,
          bytes: asset.bytes,
          fileName: asset.filename,
          folder: asset.folder,
          uploadedById: userId,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        // registered concurrently by someone else — that's fine
        return this.prisma.media.findUniqueOrThrow({ where: { publicId } });
      }
      throw err;
    }
  }

  /**
   * Replaces the image behind an existing public id. The public id (and
   * therefore every URL already stored in products/banners/...) stays the
   * same; the CDN cache is invalidated so the new image is served.
   */
  async replaceAsset(publicId: string, file: Express.Multer.File) {
    this.assertManaged(publicId);
    const sniffed = this.validateFile(file);

    const current = await this.cloudinary.getAsset(publicId).catch(() => {
      throw new BadGatewayException('Could not reach Cloudinary.');
    });
    if (!current) throw new NotFoundException('Asset not found in Cloudinary');

    let result;
    try {
      result = await this.cloudinary.uploadBuffer(file.buffer, '', {
        replacePublicId: publicId,
      });
    } catch (err) {
      this.logger.error(`Cloudinary replace failed for ${publicId}`, err as Error);
      throw new BadGatewayException(
        'Cloudinary rejected the replacement. The existing image was not changed.',
      );
    }

    // Keep an existing Media record in sync. If this fails the image itself
    // IS replaced — report that clearly instead of failing the whole request.
    let databaseSync: 'updated' | 'none' | 'failed' = 'none';
    try {
      const res = await this.prisma.media.updateMany({
        where: { publicId },
        data: {
          url: result.url,
          secureUrl: result.secureUrl,
          format: result.format,
          width: result.width,
          height: result.height,
          bytes: result.bytes,
          mimeType: sniffed.mime,
          sizeBytes: file.buffer.length,
        },
      });
      databaseSync = res.count > 0 ? 'updated' : 'none';
    } catch (err) {
      databaseSync = 'failed';
      this.logger.error(`Media record sync failed after replacing ${publicId}`, err as Error);
    }

    const asset = await this.cloudinary.getAsset(publicId).catch(() => null);
    return {
      replaced: true,
      databaseSync,
      ...(databaseSync === 'failed' && {
        warning:
          'The image was replaced in Cloudinary but the Media record could not be updated. Use "Register" / refresh to resync.',
      }),
      data: asset,
    };
  }

  /**
   * Deletes an asset from Cloudinary and its Media record, safely:
   *   1. refuses when the asset is referenced elsewhere (unless `force`),
   *   2. deletes in Cloudinary FIRST — if that fails nothing else is touched,
   *   3. then removes the Media record. If THAT fails the asset is already
   *      gone from Cloudinary, so the response says so (databaseCleanup:
   *      'failed') and a retry converges ('not found' counts as success).
   */
  async deleteAsset(publicId: string, force = false, trusted = false) {
    if (!trusted) this.assertManaged(publicId);

    const references = await this.findReferences(publicId);
    if (references.length > 0 && !force) this.throwInUse(references);

    let verdict: string;
    try {
      verdict = await this.cloudinary.destroy(publicId);
    } catch (err) {
      this.logger.error(`Cloudinary delete failed for ${publicId}`, err as Error);
      throw new BadGatewayException(
        'Cloudinary could not delete this asset. Nothing was changed.',
      );
    }
    if (verdict !== 'ok' && verdict !== 'not found') {
      throw new BadGatewayException(
        `Cloudinary refused to delete this asset (${verdict}). Nothing was changed.`,
      );
    }

    try {
      const res = await this.prisma.media.deleteMany({ where: { publicId } });
      return {
        deleted: true,
        cloudinary: verdict,
        databaseCleanup: res.count > 0 ? 'removed' : 'none',
        forced: references.length > 0,
        references,
      };
    } catch (err) {
      this.logger.error(
        `Asset ${publicId} deleted in Cloudinary but Media record cleanup failed`,
        err as Error,
      );
      return {
        deleted: true,
        cloudinary: verdict,
        databaseCleanup: 'failed',
        forced: references.length > 0,
        references,
        warning:
          'The asset was deleted from Cloudinary, but its Media record could not be removed. Delete it again to retry the cleanup.',
      };
    }
  }

  private async registeredMap(publicIds: string[]) {
    if (publicIds.length === 0) return new Map<string, string>();
    const rows = await this.prisma.media.findMany({
      where: { publicId: { in: publicIds } },
      select: { id: true, publicId: true },
    });
    return new Map(rows.map((r) => [r.publicId as string, r.id]));
  }

  private withRegistration(a: CloudinaryAsset, map: Map<string, string>) {
    return { ...a, registered: map.has(a.publicId), mediaId: map.get(a.publicId) ?? null };
  }

  private throwInUse(references: string[]): never {
    throw new ConflictException({
      code: 'ASSET_IN_USE',
      message: 'This asset is still used elsewhere and was not deleted.',
      references,
    });
  }

  /** Only letters, digits, - _ and / (no leading/trailing slash, no ".."). */
  private sanitizeFolder(folder: string): string {
    const cleaned = (folder || 'misc')
      .toLowerCase()
      .replace(/[^a-z0-9\-_/]/g, '-')
      .replace(/\/{2,}/g, '/')
      .replace(/^\/+|\/+$/g, '');
    if (!cleaned || cleaned.includes('..')) return 'misc';
    return cleaned.split('/').slice(0, 4).join('/');
  }

  /**
   * Where an asset is used. Matches on the public id (not the full URL) so it
   * still works after a replace changed the URL's version segment, or when a
   * transformed URL was pasted. Covers the known image-bearing columns; it
   * deliberately does NOT cover arbitrary rich-text/JSON beyond the product
   * descriptions, specification values and site settings listed below.
   */
  private async findReferences(needle: string): Promise<string[]> {
    if (!needle) return [];
    const like = `%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const has = (n: number) => n > 0;
    const c = (v: number | bigint | undefined) => Number(v ?? 0);

    const [
      thumbnail,
      metaImage,
      description,
      variation,
      banner,
      categoryBanner,
      popup,
      campaign,
      category,
      sizeChart,
      brand,
      store,
      option,
      galleryRows,
      specRows,
      settingRows,
    ] = await Promise.all([
      this.prisma.product.count({ where: { thumbnail: { contains: needle } } }),
      // Pre-V1 stabilization: the product SEO / social-sharing image is a media
      // reference too (it was the one product image column not checked).
      this.prisma.product.count({ where: { metaImage: { contains: needle } } }),
      this.prisma.product.count({
        where: {
          OR: [
            { shortDescription: { contains: needle } },
            { longDescription: { contains: needle } },
          ],
        },
      }),
      this.prisma.productVariation.count({ where: { image: { contains: needle } } }),
      this.prisma.banner.count({ where: { image: { contains: needle } } }),
      this.prisma.categoryBanner.count({ where: { image: { contains: needle } } }),
      this.prisma.popupModal.count({ where: { image: { contains: needle } } }),
      this.prisma.campaign.count({ where: { banner: { contains: needle } } }),
      this.prisma.category.count({ where: { image: { contains: needle } } }),
      this.prisma.sizeChart.count({ where: { image: { contains: needle } } }),
      // Prompt 4.0: every image column of a brand / shop — shop cover + banner
      // were previously NOT checked, so an in-use asset could be deleted.
      this.prisma.brand.count({
        where: {
          OR: [{ logo: { contains: needle } }, { seoImage: { contains: needle } }],
        },
      }),
      this.prisma.store.count({
        where: {
          OR: [
            { logo: { contains: needle } },
            { coverImage: { contains: needle } },
            { bannerImage: { contains: needle } },
            { seoImage: { contains: needle } },
          ],
        },
      }),
      this.prisma.attributeOption.count({ where: { imageUrl: { contains: needle } } }),
      // String[] column: Prisma has no "element contains", so use SQL.
      this.prisma.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*)::bigint AS n FROM "products" p
        WHERE EXISTS (SELECT 1 FROM unnest(p."gallery") g WHERE g LIKE ${like})`,
      this.prisma.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*)::bigint AS n FROM "product_attribute_values"
        WHERE "value"::text LIKE ${like}`,
      this.prisma.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*)::bigint AS n FROM "site_settings"
        WHERE "value"::text LIKE ${like}`,
    ]);

    const found: string[] = [];
    const add = (label: string, n: number) => has(n) && found.push(`${label} (${n})`);
    add('product thumbnail', thumbnail);
    add('product SEO image', metaImage);
    add('product gallery', c(galleryRows[0]?.n));
    add('product description', description);
    add('variation image', variation);
    add('product specification', c(specRows[0]?.n));
    add('banner', banner);
    add('category banner', categoryBanner);
    add('category image', category);
    add('popup', popup);
    add('campaign banner', campaign);
    add('size chart', sizeChart);
    add('brand image', brand);
    add('shop image', store);
    add('attribute option image', option);
    add('site settings', c(settingRows[0]?.n));
    return found;
  }

  /**
   * Validates an upload against its ACTUAL content, not the client's Content-Type or file name: non-empty, within the
   * configured size limit (media.maxFileSizeMb), and really a JPEG / PNG / WebP / AVIF / GIF. Returns what was detected.
   */
  private validateFile(file: Express.Multer.File): SniffedUploadImage {
    if (!file) throw new BadRequestException('No file uploaded');
    const buf = file.buffer;
    if (!buf || buf.length === 0) {
      throw new BadRequestException('The uploaded file is empty or unreadable');
    }

    const maxMb = Number(this.config.get('media.maxFileSizeMb')) || 5;
    if (buf.length > maxMb * 1024 * 1024) {
      throw new BadRequestException(`File too large. Max ${maxMb}MB`);
    }

    const sniffed = sniffUploadImage(buf);
    if (!sniffed) {
      throw new BadRequestException(
        `Unsupported or corrupted file. Only real ${ALLOWED_FORMATS_LABEL} images are accepted.`,
      );
    }
    return sniffed;
  }

  /** Display name only (never a path): last path segment, no control characters, at most 200 characters. */
  private safeFileName(name?: string): string | null {
    if (!name) return null;
    const base = name.split(/[\\/]/).pop() ?? '';
    // eslint-disable-next-line no-control-regex
    const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
    return cleaned || null;
  }

  // ===========================================================================
  // PHASE 02 — YouTube preview (metadata + availability only; nothing is downloaded or re-hosted)
  // ===========================================================================

  /**
   * Validates a YouTube link and asks YouTube's public oEmbed endpoint whether the video can be shown. The request
   * goes to a fixed host with a URL we build from the validated 11-character id — never to the pasted URL — and the
   * thumbnail/embed URLs in the answer are built from the id too. A network problem yields status "unknown" (the
   * caller must not block saving on it).
   */
  async previewYoutube(raw?: string) {
    if (!raw || !raw.trim()) throw new BadRequestException('url is required');
    const check = checkVideoUrl(raw);
    if (!check.ok) throw new BadRequestException(check.reason);
    if (check.kind !== 'youtube') {
      throw new BadRequestException('Not a YouTube video link');
    }
    const video = check.video;

    const hit = this.ytCache.get(video.id);
    if (hit && Date.now() - hit.at < YT_CACHE_TTL_MS) return { data: hit.value };

    const { status, title, author } = await this.lookupYoutube(video);
    const value = {
      ...video,
      status,
      title: title ?? null,
      author: author ?? null,
    };
    // "unknown" is a transient failure: never cache it
    if (status !== 'unknown') {
      if (this.ytCache.size >= YT_CACHE_MAX) {
        const oldest = this.ytCache.keys().next().value;
        if (oldest !== undefined) this.ytCache.delete(oldest);
      }
      this.ytCache.set(video.id, { at: Date.now(), value });
    }
    return { data: value };
  }

  private async lookupYoutube(
    video: YouTubeVideo,
  ): Promise<{ status: YouTubeAvailability; title?: string; author?: string }> {
    const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(video.watchUrl)}`;
    try {
      const res = await this.httpFetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(YT_TIMEOUT_MS),
        headers: { Accept: 'application/json' },
      });
      if (res.status === 200) {
        const body = (await res.json()) as { title?: unknown; author_name?: unknown };
        const clean = (v: unknown) =>
          // eslint-disable-next-line no-control-regex
          typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200) : undefined;
        return { status: 'available', title: clean(body?.title), author: clean(body?.author_name) };
      }
      if (res.status === 404) return { status: 'unavailable' }; // removed, private or never existed
      if (res.status === 401 || res.status === 403) return { status: 'embedding_disabled' };
      return { status: 'unknown' };
    } catch (err) {
      this.logger.warn(`YouTube oEmbed lookup failed for ${video.id}: ${(err as Error)?.message}`);
      return { status: 'unknown' };
    }
  }
}
