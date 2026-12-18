/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { sanitizeDescriptionHtml } from '../../common/utils/description-sanitizer.util';
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  HOME_LAYOUT_DRAFT_KEY,
  isHomeLayoutKey,
  validateHomepageLayout,
} from './homepage-layout.util';
import { BadRequestException } from '@nestjs/common';
import { INVOICE_BUSINESS_SETTING_KEY, validateInvoiceBusinessInput } from '../invoices/invoice-business.util';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { UpsertSettingDto } from './dto/create-settings.dto';
import { UpdateSettingDto } from './dto/update-settings.dto';

const CACHE_TTL_SECONDS = 300;
const cacheKey = (key: string) => `setting:${key}`;

// Only these keys may ever be read without authentication. Everything else
// (payment_gateway, ecommerce_tracking's secret half, etc.) can hold real
// credentials and must stay admin-only — the generic key/value model has no
// per-field access control, so the allowlist is enforced per-key instead.
const PUBLIC_SETTING_KEYS = new Set([
  'basic_information',
  'seo_setup',
  'social_media_link',
  'header_setup',
  'footer_setup',
  'about_setup',
  'product_sections',
  'homepage_layout',
  'theme_colors',
  'cookies_agreement',
  // PHASE 04: only { enabled, sessionTimeoutMinutes } - read by the storefront tracker; holds no secret.
  'visitor_tracking',
  'tracking_public',
  'payment_methods_public',
  'custom_script',
]);

// P6: these setting fields hold admin-authored HTML that the storefront renders
// with dangerouslySetInnerHTML (cookie banner text, About mission/vision).
// They are sanitized on write with the product-description allow-list. Other
// keys (custom_script, tracking_*) are deliberately admin-supplied code and
// are NOT touched — that is the feature; see the P6 report for the trust model.
const HTML_FIELDS = new Set(['agreementText', 'missionText', 'visionText']);

export function sanitizeSettingHtmlFields(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => sanitizeSettingHtmlFields(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] =
      HTML_FIELDS.has(k) && typeof v === 'string'
        ? (sanitizeDescriptionHtml(v) ?? '')
        : sanitizeSettingHtmlFields(v, depth + 1);
  }
  return out;
}

@Injectable()
export class SettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  // Homepage layout keys: validated, and the DRAFT is revision-checked under a row
  // lock so two admins saving at once cannot silently overwrite each other
  // (the second writer gets 409 and the builder shows its conflict dialog).
  private async writeHomepageLayout(key: string, raw: unknown) {
    const layout = validateHomepageLayout(raw);
    try {
      const record = await this.prisma.$transaction(async (tx) => {
        if (key === HOME_LAYOUT_DRAFT_KEY) {
          const rows = await tx.$queryRaw<{ revision: number }[]>`
            SELECT CASE WHEN (value->>'revision') ~ '^[0-9]+$' THEN (value->>'revision')::int ELSE 0 END AS revision
            FROM site_settings WHERE key = ${key} FOR UPDATE`;
          if (rows.length > 0 && layout.revision <= Number(rows[0].revision)) {
            throw new ConflictException('The Homepage draft was changed somewhere else. Reload it and try again.');
          }
        }
        return tx.siteSetting.upsert({
          where: { key },
          update: { value: layout as unknown as Prisma.InputJsonValue },
          create: { key, value: layout as unknown as Prisma.InputJsonValue },
        });
      });
      await this.redis.del(cacheKey(key));
      return record;
    } catch (err) {
      // two first-ever saves racing on the unique key
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('The Homepage draft was changed somewhere else. Reload it and try again.');
      }
      throw err;
    }
  }

  // 12C-A-F2: the invoice business identity is validated and normalised before it is stored (text limits, https logo on an
  // allow-listed host, valid e-mail / phone / registration numbers); other keys are untouched.
  private checkKnownKey(key: string, raw: unknown): unknown {
    if (key !== INVOICE_BUSINESS_SETTING_KEY) return raw;
    const r = validateInvoiceBusinessInput(raw);
    if (!r.ok) throw new BadRequestException(r.errors.join('; '));
    return r.value;
  }

  async upsert(dto: UpsertSettingDto) {
    if (isHomeLayoutKey(dto.key)) return this.writeHomepageLayout(dto.key, dto.value);
    const value = sanitizeSettingHtmlFields(this.checkKnownKey(dto.key, dto.value)) as any;
    const record = await this.prisma.siteSetting.upsert({
      where: { key: dto.key },
      update: { value },
      create: { key: dto.key, value },
    });
    await this.redis.del(cacheKey(dto.key));
    return record;
  }

  async findAll() {
    const data = await this.prisma.siteSetting.findMany({
      orderBy: { key: 'asc' },
    });
    return { data, meta: { total: data.length } };
  }

  async findByKey(key: string) {
    // Single-flight cache-aside: concurrent misses (every page view reads these) share one DB read,
    // and a Redis outage simply reads the database.
    const value = await this.redis.getOrSet(cacheKey(key), CACHE_TTL_SECONDS, async () => {
      const record = await this.prisma.siteSetting.findUnique({ where: { key } });
      return record ? record.value : null;
    });
    if (value === null || value === undefined) throw new NotFoundException(`Setting '${key}' not found`);
    return { key, value };
  }

  // Used by the unauthenticated public route — same lookup as findByKey, but
  // refuses to serve anything outside the allowlist above.
  //
  // Unlike findByKey (admin-only, where "this key doesn't exist yet" is
  // useful signal for an empty admin form), a missing key here is a
  // completely normal state — a fresh install, or a setting the admin
  // simply hasn't configured yet — not an error. Throwing a 404 for it
  // (as this used to do, by delegating straight to findByKey) meant every
  // public page checking an unconfigured setting got a genuine HTTP error
  // response instead of "no value yet", which is what "several settings
  // return 404" during initial setup was actually caused by.
  async findPublicByKey(key: string) {
    if (!PUBLIC_SETTING_KEYS.has(key)) {
      throw new ForbiddenException('This setting is not publicly accessible');
    }
    try {
      return await this.findByKey(key);
    } catch (err) {
      if (err instanceof NotFoundException) {
        return { key, value: null };
      }
      throw err;
    }
  }

  async update(key: string, dto: UpdateSettingDto) {
    const existing = await this.prisma.siteSetting.findUnique({
      where: { key },
    });
    if (!existing) throw new NotFoundException(`Setting '${key}' not found`);
    if (isHomeLayoutKey(key)) return this.writeHomepageLayout(key, dto.value);

    const updated = await this.prisma.siteSetting.update({
      where: { key },
      data: { value: sanitizeSettingHtmlFields(this.checkKnownKey(key, dto.value)) as any },
    });
    await this.redis.del(cacheKey(key));
    return updated;
  }

  async remove(key: string) {
    const existing = await this.prisma.siteSetting.findUnique({
      where: { key },
    });
    if (!existing) throw new NotFoundException(`Setting '${key}' not found`);
    await this.redis.del(cacheKey(key));
    return this.prisma.siteSetting.delete({ where: { key } });
  }
}
