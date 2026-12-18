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

const THEME_COLOR_DEFAULTS = {
  primaryColor: '#ec4f11', secondaryColor: '#3d265f', tertiaryColor: '#006c49',
  backgroundPrimaryColor: '#ffffff', backgroundSecondaryColor: '#f8fafc',
  textPrimaryColor: '#171717', textSecondaryColor: '#475569', textMutedColor: '#64748b',
  surfaceMutedColor: '#f1f5f9', borderColor: '#e2e8f0', discountColor: '#dc2626',
  flashSaleColor: '#ea580c', successColor: '#16a34a', warningColor: '#d97706',
  errorColor: '#dc2626', infoColor: '#0284c7',
} as const;

const APPEARANCE_DEFAULTS = {
  fontFamily: 'geist', headingWeight: 700, bodyWeight: 400, baseFontSize: 16, headingScale: 1.15, bodyLineHeight: 1.55,
  buttonRadius: 10, buttonSize: 'comfortable', buttonHoverBrightness: 0.92, cardBackground: '#ffffff', cardBorderVisible: true,
  cardRadius: 14, cardShadow: 'subtle', cardImageRatio: 'square', cardContentSpacing: 12, newBadgeColor: '#16a34a',
  featuredBadgeColor: '#3d265f', badgeRadius: 6, badgeFontWeight: 700, inputBackground: '#ffffff', inputBorder: '#e2e8f0',
  inputText: '#171717', inputFocus: '#ec4f11', inputPlaceholder: '#64748b', inputRadius: 8, headerBackground: '#ffffff',
  headerText: '#171717', navBackground: '#ffffff', navActive: '#ec4f11', mobileNavBackground: '#ffffff', mobileNavActive: '#ec4f11',
  footerBackground: '#f8fafc', footerText: '#475569', contentMaxWidth: 1280, sectionSpacing: 48, productGridGap: 20,
  cardGap: 16, radiusPreset: 'comfortable', surfacePreset: 'clean', shadowPreset: 'subtle',
} as const;

const THEME_COLOR_FIELDS = new Set([
  'primaryColor', 'secondaryColor', 'tertiaryColor', 'backgroundPrimaryColor', 'backgroundSecondaryColor', 'textPrimaryColor',
  'textSecondaryColor', 'textMutedColor', 'surfaceMutedColor', 'borderColor', 'discountColor', 'flashSaleColor', 'successColor',
  'warningColor', 'errorColor', 'infoColor', 'cardBackground', 'newBadgeColor', 'featuredBadgeColor', 'inputBackground',
  'inputBorder', 'inputText', 'inputFocus', 'inputPlaceholder', 'headerBackground', 'headerText', 'navBackground', 'navActive',
  'mobileNavBackground', 'mobileNavActive', 'footerBackground', 'footerText',
]);
const THEME_ENUMS: Record<string, string[]> = {
  fontFamily: ['geist', 'system'], buttonSize: ['compact', 'comfortable', 'large'], cardShadow: ['none', 'subtle', 'medium', 'strong'],
  cardImageRatio: ['square', 'portrait', 'landscape', 'natural'], radiusPreset: ['sharp', 'comfortable', 'rounded'],
  surfacePreset: ['clean', 'outlined', 'soft'], shadowPreset: ['none', 'subtle', 'medium', 'strong'],
};
const THEME_RANGES: Record<string, [number, number]> = {
  headingWeight: [400, 900], bodyWeight: [300, 700], baseFontSize: [14, 20], headingScale: [1, 1.5], bodyLineHeight: [1.2, 2],
  buttonRadius: [0, 32], buttonHoverBrightness: [.75, 1], cardRadius: [0, 32], cardContentSpacing: [4, 32], badgeRadius: [0, 20],
  badgeFontWeight: [400, 900], inputRadius: [0, 24], contentMaxWidth: [960, 1920], sectionSpacing: [16, 128],
  productGridGap: [4, 48], cardGap: [4, 48],
};

function validateThemeColors(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('Theme colors must be an object');
  }
  const input = raw as Record<string, unknown>;
  const legacyMap: Record<string, unknown> = {
    ...input,
    tertiaryColor: input.tertiaryColor ?? input.accentColor,
    backgroundPrimaryColor: input.backgroundPrimaryColor ?? input.backgroundColor,
    textPrimaryColor: input.textPrimaryColor ?? input.textColor,
    errorColor: input.errorColor ?? input.dangerColor,
  };
  const output: Record<string, string | number | boolean> = {};
  const fields = { ...THEME_COLOR_DEFAULTS, ...APPEARANCE_DEFAULTS };
  for (const [key, fallback] of Object.entries(fields)) {
    let value = legacyMap[key] ?? fallback;
    if (THEME_COLOR_FIELDS.has(key)) {
      if (typeof value !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(value)) throw new BadRequestException(`Invalid HEX color for ${key}`);
      value = value.toLowerCase();
    } else if (key === 'cardBorderVisible') {
      if (typeof value !== 'boolean') throw new BadRequestException('Invalid value for cardBorderVisible');
    } else if (THEME_ENUMS[key]) {
      if (typeof value !== 'string' || !THEME_ENUMS[key].includes(value)) throw new BadRequestException(`Invalid value for ${key}`);
    } else if (THEME_RANGES[key]) {
      const [min, max] = THEME_RANGES[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new BadRequestException(`Invalid value for ${key}`);
    }
    output[key] = value as string | number | boolean;
  }
  return output;
}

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
    if (key === 'theme_colors') return validateThemeColors(raw);
    if (key !== INVOICE_BUSINESS_SETTING_KEY) return raw;
    const r = validateInvoiceBusinessInput(raw);
    if (!r.ok) throw new BadRequestException(r.errors.join('; '));
    return r.value;
  }

  private assertThemeRole(key: string, role?: string) {
    if (key === 'theme_colors' && role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Only a Super Admin can change storefront theme colors');
    }
  }

  async upsert(dto: UpsertSettingDto, role?: string) {
    this.assertThemeRole(dto.key, role);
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

  async update(key: string, dto: UpdateSettingDto, role?: string) {
    this.assertThemeRole(key, role);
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

  async remove(key: string, role?: string) {
    this.assertThemeRole(key, role);
    const existing = await this.prisma.siteSetting.findUnique({
      where: { key },
    });
    if (!existing) throw new NotFoundException(`Setting '${key}' not found`);
    await this.redis.del(cacheKey(key));
    return this.prisma.siteSetting.delete({ where: { key } });
  }
}
