/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { sanitizeDescriptionHtml } from '../../common/utils/description-sanitizer.util';
import {
  Injectable,
  Logger,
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
import { AuditLogService } from '../rbac/audit-log.service';
import { sanitizeJobError } from '../../jobs/job-errors';
import { isValidSettingKey, projectPublicValue, PUBLIC_SETTING_KEYS } from './settings-registry';
import { recordSettingAuditBestEffort, settingAuditEntry } from './settings-audit.util';
import { IntegrationVaultService } from '../integration-vault/integration-vault.service';
import { isReservedVaultKey, VAULT_KEY_PREFIX } from '../integration-vault/integration-credentials';
import { isReservedPlatformKey } from '../platform-features/feature-keys';

const CACHE_TTL_SECONDS = 300;
/** Longer than any key the unique index can hold: such a key cannot exist, so it is not looked up. */
const MAX_LOOKUP_KEY_LENGTH = 2000;
const cacheKey = (key: string) => `setting:${key}`;

// Only the keys marked `public` in settings-registry.ts may ever be read without authentication (the same 14 keys this file
// held inline before V1.1.0 Task 06; a test pins the list). Everything else (payment_gateway, ecommerce_tracking's secret half,
// etc.) can hold real credentials and stays admin-only - the generic key/value model has no per-field access control, so the
// allowlist is enforced per key.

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
  private readonly logger = new Logger(SettingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    // V1.1.0 Task 06: TypeScript-optional so existing construction is unchanged; Nest injects it (SettingsModule imports RbacModule).
    private readonly auditLog?: AuditLogService,
    // V1.1.0 Task 07: optional integration credential vault (opt-in via VAULT_ENABLED). When it is not active nothing below changes.
    private readonly vault?: IntegrationVaultService,
  ) {}

  /** Admin-facing copy of a credential-bearing setting: credential values are replaced by the mask (never plaintext). */
  private masked<T extends { key: string; value: unknown }>(rec: T): T {
    return this.vault?.appliesTo(rec.key) ? { ...rec, value: this.vault.maskSettingValue(rec.key, rec.value) } : rec;
  }

  /** Runs the credential-aware write (vault + site_settings row in ONE transaction) for vault-managed keys. */
  private async writeVaulted(key: string, value: unknown, role: string | undefined, actorId: string | null) {
    let afterCommit: () => Promise<void> = () => Promise.resolve();
    const record = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // lock BEFORE reading the row: the write plan is computed from it, and on a first write there is no row to lock
      await this.vault!.lockIntegration(tx, key);
      const existing = await tx.siteSetting.findUnique({ where: { key } });
      const plan = await this.vault!.writeSettingValue(tx, key, value, existing?.value, role, actorId);
      afterCommit = plan.afterCommit;
      return tx.siteSetting.upsert({ where: { key }, update: { value: plan.storedValue as any }, create: { key, value: plan.storedValue as any } });
    });
    await afterCommit();
    return record;
  }

  // Settings audit rows are written AFTER the write succeeded and never change its outcome (best-effort, like the other producers).
  private audit(entry: ReturnType<typeof settingAuditEntry>) {
    return recordSettingAuditBestEffort(this.auditLog, entry, (m, e) =>
      this.logger.error(`${m}: ${sanitizeJobError(e)}`),
    );
  }

  /**
   * Read-only snapshot: the audit diff AND "does this key already exist?" (new keys must pass the key-shape check, stored
   * legacy keys must stay updatable). A failed read never blocks a write by itself: `known: false` reports "could not tell".
   * A key longer than any storable key (the unique index cannot hold it) is reported as absent without a database round trip.
   */
  private async snapshot(key: string): Promise<{ known: boolean; existed: boolean; value: unknown }> {
    if (key.length > MAX_LOOKUP_KEY_LENGTH) return { known: true, existed: false, value: undefined };
    try {
      const row = await this.prisma.siteSetting.findUnique({ where: { key }, select: { value: true } });
      return row ? { known: true, existed: true, value: row.value } : { known: true, existed: false, value: undefined };
    } catch {
      return { known: false, existed: true, value: undefined }; // unknown: audit as an update without a before-state
    }
  }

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

  /** `actorId` is the AUTHENTICATED user (controller: @CurrentUser('id')); it is never read from the request body. */
  async upsert(dto: UpsertSettingDto, role?: string, actorId?: string | null) {
    // V1.1.0 Task 07: the vault's storage namespace is not reachable through the generic settings API.
    if (isReservedVaultKey(dto.key)) throw new ForbiddenException('This setting key is reserved');
    // V1.1.0 Task 08: the platform feature configuration is managed only through PlatformFeaturesService
    if (isReservedPlatformKey(dto.key)) throw new ForbiddenException('This setting key is reserved');
    this.assertThemeRole(dto.key, role);
    // V1.1.0 Task 06: a NEW key must have a sane shape (unbounded strings used to reach the unique index). A key that is already
    // stored keeps working through this API even if it predates the rule (legacy / custom keys are never renamed or blocked).
    const before = await this.snapshot(dto.key);
    if (!isValidSettingKey(dto.key) && !(before.known && before.existed)) {
      // new key, or existence could not be determined: enforce the shape (a valid key is never blocked by a failed read)
      throw new BadRequestException('Setting key may contain only letters, digits and _ . : - (1-100 characters)');
    }
    if (isHomeLayoutKey(dto.key)) {
      const rec = await this.writeHomepageLayout(dto.key, dto.value);
      await this.audit(settingAuditEntry({ actorId: actorId ?? null, key: dto.key, before: before.value, after: rec.value, existed: before.existed }));
      return rec;
    }
    const value = sanitizeSettingHtmlFields(this.checkKnownKey(dto.key, dto.value)) as any;
    const record = this.vault?.appliesTo(dto.key)
      ? await this.writeVaulted(dto.key, value, role, actorId ?? null)
      : await this.prisma.siteSetting.upsert({
          where: { key: dto.key },
          update: { value },
          create: { key: dto.key, value },
        });
    await this.redis.del(cacheKey(dto.key));
    await this.audit(settingAuditEntry({ actorId: actorId ?? null, key: dto.key, before: before.value, after: record.value, existed: before.existed }));
    return this.masked(record);
  }

  async findAll() {
    const rows = await this.prisma.siteSetting.findMany({
      // the vault's encrypted blobs live in this table under a reserved prefix and are never listed
      where: { NOT: { key: { startsWith: VAULT_KEY_PREFIX } } },
      orderBy: { key: 'asc' },
    });
    // V1.1.0 Task 08: the platform feature configuration row is not a generic setting (kept out of the query so its shape is unchanged)
    const data = rows.filter((r) => !isReservedPlatformKey(r.key)).map((r) => this.masked(r));
    return { data, meta: { total: data.length } };
  }

  async findByKey(key: string) {
    if (isReservedVaultKey(key)) throw new NotFoundException(`Setting '${key}' not found`);
    if (isReservedPlatformKey(key)) throw new NotFoundException(`Setting '${key}' not found`);
    // Single-flight cache-aside: concurrent misses (every page view reads these) share one DB read,
    // and a Redis outage simply reads the database.
    const value = await this.redis.getOrSet(cacheKey(key), CACHE_TTL_SECONDS, async () => {
      const record = await this.prisma.siteSetting.findUnique({ where: { key } });
      return record ? record.value : null;
    });
    if (value === null || value === undefined) throw new NotFoundException(`Setting '${key}' not found`);
    // the cache holds the stored row value (mask / legacy); credential values are masked per response, never cached decrypted
    return this.masked({ key, value });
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
      const found = await this.findByKey(key);
      // a key that documents its public shape (visitor_tracking) serves only those fields
      return { key: found.key, value: projectPublicValue(key, found.value) };
    } catch (err) {
      if (err instanceof NotFoundException) {
        return { key, value: null };
      }
      throw err;
    }
  }

  async update(key: string, dto: UpdateSettingDto, role?: string, actorId?: string | null) {
    if (isReservedVaultKey(key)) throw new NotFoundException(`Setting '${key}' not found`);
    if (isReservedPlatformKey(key)) throw new NotFoundException(`Setting '${key}' not found`);
    this.assertThemeRole(key, role);
    const existing = await this.prisma.siteSetting.findUnique({
      where: { key },
    });
    if (!existing) throw new NotFoundException(`Setting '${key}' not found`);
    if (isHomeLayoutKey(key)) {
      const rec = await this.writeHomepageLayout(key, dto.value);
      await this.audit(settingAuditEntry({ actorId: actorId ?? null, key, before: existing.value, after: rec.value, existed: true }));
      return rec;
    }

    const newValue = sanitizeSettingHtmlFields(this.checkKnownKey(key, dto.value)) as any;
    const updated = this.vault?.appliesTo(key)
      ? await this.writeVaulted(key, newValue, role, actorId ?? null)
      : await this.prisma.siteSetting.update({
          where: { key },
          data: { value: newValue },
        });
    await this.redis.del(cacheKey(key));
    await this.audit(settingAuditEntry({ actorId: actorId ?? null, key, before: existing.value, after: updated.value, existed: true }));
    return this.masked(updated);
  }

  async remove(key: string, role?: string, actorId?: string | null) {
    if (isReservedVaultKey(key)) throw new NotFoundException(`Setting '${key}' not found`);
    if (isReservedPlatformKey(key)) throw new NotFoundException(`Setting '${key}' not found`);
    this.assertThemeRole(key, role);
    const existing = await this.prisma.siteSetting.findUnique({
      where: { key },
    });
    if (!existing) throw new NotFoundException(`Setting '${key}' not found`);
    let removed: NonNullable<typeof existing>;
    if (this.vault?.appliesTo(key)) {
      // deleting the integration setting also deletes its encrypted credentials, atomically
      if (role !== 'SUPER_ADMIN') throw new ForbiddenException('Only a Super Admin can delete integration credentials');
      let afterCommit: () => Promise<void> = () => Promise.resolve();
      removed = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        afterCommit = await this.vault!.deleteIntegration(tx, key, actorId ?? null);
        return tx.siteSetting.delete({ where: { key } });
      });
      await afterCommit();
    } else {
      removed = await this.prisma.siteSetting.delete({ where: { key } });
    }
    // V1.1.0 Task 06: invalidate AFTER the row is gone. The old order (cache first, then delete) let a concurrent reader
    // re-cache the soon-deleted value for up to CACHE_TTL_SECONDS.
    await this.redis.del(cacheKey(key));
    await this.audit(settingAuditEntry({ actorId: actorId ?? null, key, before: existing.value, after: undefined, existed: true }));
    return this.masked(removed);
  }
}
