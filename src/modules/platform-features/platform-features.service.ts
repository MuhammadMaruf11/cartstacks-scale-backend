import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { AuditLogService } from '../rbac/audit-log.service';
import { recordSettingAuditBestEffort } from '../settings/settings-audit.util';
import { sanitizeJobError } from '../../jobs/job-errors';
import { featureAuditEntries } from './feature-audit.util';
import { FEATURE_CACHE_KEY, FEATURE_CONFIG_KEY } from './feature-keys';
import {
  DEFAULT_REGISTRY,
  EMPTY_CONFIG,
  configContentKey,
  evaluateFlag,
  evaluateModule,
  evaluateVisibility,
  moduleDisableable,
  normalizeConfig,
  parseStoredConfig,
  validateConfig,
  validateRegistry,
} from './feature-registry';
import type { FeatureConfig, Registry } from './feature-registry';
import { UpdateFeaturesDto } from './dto/update-features.dto';

export const FEATURE_REGISTRY_TOKEN = 'PLATFORM_FEATURE_REGISTRY';
const REDIS_TTL_SECONDS = 300;
/** In-process snapshot lifetime. Upper bound for how long ANOTHER instance may serve the previous value when Redis is down or
 *  its invalidation was missed; with a healthy shared Redis, a write is visible everywhere as soon as the key is deleted. */
export const LOCAL_TTL_MS = 3000;

export class ModuleDisabledException extends ForbiddenException {
  constructor(moduleId: string) {
    super({
      code: 'MODULE_DISABLED',
      message: `MODULE_DISABLED: the '${moduleId}' module is currently disabled`,
    });
  }
}

@Injectable()
export class PlatformFeaturesService {
  private readonly logger = new Logger(PlatformFeaturesService.name);
  private local: { cfg: FeatureConfig; exp: number } | null = null;
  private lastGood: FeatureConfig | null = null;
  private gen = 0; // bumps on every local write: a read that started before it must not repopulate the local snapshot
  private warned = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    // optional like the Task 06 producers: construction in older tests stays valid; Nest injects it (RbacModule is imported)
    private readonly auditLog?: AuditLogService,
    /** injectable for tests; production always uses the one registry (provided by PlatformFeaturesModule) */
    @Optional()
    @Inject(FEATURE_REGISTRY_TOKEN)
    private readonly registry: Registry = DEFAULT_REGISTRY,
  ) {
    const problems = validateRegistry(this.registry);
    if (problems.length)
      throw new Error(`Invalid feature registry: ${problems.join('; ')}`);
  }

  // ------------------------------------------------------------------------------------------ reading / evaluation
  /**
   * Never throws. Order: in-process snapshot (3 s) -> Redis (shared, 300 s, invalidated on write) -> database.
   * If every source fails the last good snapshot is used, else the defaults (everything enabled = legacy behaviour).
   */
  async getConfig(): Promise<FeatureConfig> {
    const now = Date.now();
    if (this.local && this.local.exp > now) return this.local.cfg;
    const startedGen = this.gen;
    try {
      const raw = await this.redis.getOrSet<unknown>(
        FEATURE_CACHE_KEY,
        REDIS_TTL_SECONDS,
        async () => {
          const row = await this.prisma.siteSetting.findUnique({
            where: { key: FEATURE_CONFIG_KEY },
            select: { value: true },
          });
          return row?.value ?? EMPTY_CONFIG; // never null: a missing row is cached too, so the default state costs no query per evaluation
        },
      );
      const cfg = parseStoredConfig(raw, this.registry);
      this.lastGood = cfg;
      if (startedGen === this.gen)
        this.local = { cfg, exp: Date.now() + LOCAL_TTL_MS };
      return cfg;
    } catch (err) {
      this.logger.error(
        `feature configuration could not be read; using ${this.lastGood ? 'the last known' : 'the default'} state: ${sanitizeJobError(err)}`,
      );
      return this.lastGood ?? EMPTY_CONFIG;
    }
  }

  async isModuleEnabled(id: string): Promise<boolean> {
    const e = evaluateModule(await this.getConfig(), id, this.registry);
    if (e.source === 'unknown')
      this.warnOnce(
        `module:${id}`,
        `evaluation of unknown module '${id}' (treated as enabled)`,
      );
    return e.enabled;
  }

  async isFlagEnabled(id: string): Promise<boolean> {
    const e = evaluateFlag(await this.getConfig(), id, this.registry);
    if (e.source === 'unknown')
      this.warnOnce(
        `flag:${id}`,
        `evaluation of unknown flag '${id}' (treated as off)`,
      );
    return e.enabled;
  }

  /** Background workers: may NEW work be started? (module enabled AND, when given, the kill switch allows it). Existing/in-flight work is never touched. */
  async allowsNewWork(
    moduleId: string,
    killSwitchId?: string,
  ): Promise<boolean> {
    if (!(await this.isModuleEnabled(moduleId))) return false;
    return killSwitchId ? this.isFlagEnabled(killSwitchId) : true;
  }

  async assertModuleEnabled(id: string): Promise<void> {
    if (!(await this.isModuleEnabled(id)))
      throw new ModuleDisabledException(id);
  }

  private warnOnce(k: string, m: string) {
    if (this.warned.has(k)) return;
    this.warned.add(k);
    this.logger.warn(m);
  }

  // ------------------------------------------------------------------------------------------ views
  /** Administrator view (permission platform.features.view). */
  async describe() {
    const cfg = await this.getConfig();
    const issues = validateConfig(cfg, this.registry);
    const modules = this.registry.modules.map((m) => {
      const ev = evaluateModule(cfg, m.id, this.registry);
      const dependents = this.registry.modules
        .filter(
          (d) =>
            d.requires.includes(m.id) &&
            evaluateModule(cfg, d.id, this.registry).enabled,
        )
        .map((d) => d.id);
      return {
        id: m.id,
        name: m.name,
        description: m.description,
        category: m.category,
        protected: m.protected,
        protectedReason: m.protectedReason ?? null,
        defaultEnabled: m.defaultEnabled,
        enabled: ev.enabled,
        source: ev.source,
        disableable: moduleDisableable(m),
        requires: m.requires,
        enabledDependents: dependents,
        enforcement: m.enforcement,
        nav: m.nav ?? null,
        uiVisible: evaluateVisibility(cfg, m.id, this.registry),
        fallback: m.fallback,
      };
    });
    const flags = this.registry.flags.map((f) => {
      const ev = evaluateFlag(cfg, f.id, this.registry);
      return {
        id: f.id,
        kind: f.kind,
        name: f.name,
        description: f.description,
        module: f.module,
        defaultValue: f.defaultValue,
        value: ev.enabled,
        source: ev.source,
        fallback: f.fallback,
      };
    });
    return {
      revision: cfg.revision,
      updatedAt: cfg.updatedAt ?? null,
      modules,
      flags,
      issues,
    };
  }

  /** Booleans only, for ids flagged clientVisible. No descriptions, dependencies, protection details or audit data. */
  async clientConfig() {
    const cfg = await this.getConfig();
    const modules: Record<string, { enabled: boolean; visible: boolean }> = {};
    for (const m of this.registry.modules)
      if (m.clientVisible)
        modules[m.id] = {
          enabled: evaluateModule(cfg, m.id, this.registry).enabled,
          visible: evaluateVisibility(cfg, m.id, this.registry),
        };
    const flags: Record<string, boolean> = {};
    for (const f of this.registry.flags)
      if (f.clientVisible)
        flags[f.id] = evaluateFlag(cfg, f.id, this.registry).enabled;
    return { revision: cfg.revision, modules, flags };
  }

  // ------------------------------------------------------------------------------------------ writing
  private invalidate() {
    this.gen++;
    this.local = null;
    return this.redis.del(FEATURE_CACHE_KEY);
  }

  async update(dto: UpdateFeaturesDto, actorId: string | null) {
    const reg = this.registry;
    const mods = dto.modules ?? {};
    const flags = dto.flags ?? {};
    const ui = dto.ui ?? {};
    if (
      Object.keys(mods).length +
        Object.keys(flags).length +
        Object.keys(ui).length ===
      0
    )
      throw new BadRequestException({
        code: 'NO_CHANGES',
        message: 'NO_CHANGES: nothing to change',
      });
    const errors: string[] = [];
    for (const [id, v] of Object.entries(mods)) {
      const def = reg.modules.find((m) => m.id === id);
      if (!def) {
        errors.push(`Unknown module '${id}'`);
        continue;
      }
      if (typeof v !== 'boolean')
        errors.push(`Module '${id}': value must be a boolean`);
      else if (def.protected)
        throw new ForbiddenException({
          code: 'PROTECTED_MODULE',
          message: `PROTECTED_MODULE: '${id}' is a protected core module and cannot be changed`,
        });
      else if (!v && !moduleDisableable(def))
        errors.push(
          `Module '${id}' cannot be disabled: backend enforcement is not available for it`,
        );
    }
    for (const [id, v] of Object.entries(flags)) {
      if (!reg.flags.some((f) => f.id === id))
        errors.push(`Unknown flag '${id}'`);
      else if (typeof v !== 'boolean')
        errors.push(`Flag '${id}': value must be a boolean`);
    }
    for (const [id, v] of Object.entries(ui)) {
      const def = reg.modules.find((m) => m.id === id);
      if (!def) errors.push(`Unknown module '${id}' (ui)`);
      else if (typeof v !== 'boolean')
        errors.push(`UI visibility '${id}': value must be a boolean`);
      else if (def.protected || !def.nav?.hideable)
        errors.push(`UI visibility of '${id}' cannot be changed`);
    }
    if (errors.length)
      throw new BadRequestException({
        code: 'INVALID_FEATURE_CONFIG',
        message: errors,
      });

    const result = await this.writeLocked((current) => {
      if (
        dto.expectedRevision !== undefined &&
        dto.expectedRevision !== current.revision
      ) {
        throw new ConflictException({
          code: 'REVISION_CONFLICT',
          message: `REVISION_CONFLICT: the configuration is at revision ${current.revision}; reload and try again`,
        });
      }
      const next: FeatureConfig = {
        ...current,
        modules: { ...current.modules },
        flags: { ...current.flags },
        ui: { ...current.ui },
      };
      for (const [id, v] of Object.entries(mods))
        next.modules[id] = { enabled: v };
      for (const [id, v] of Object.entries(flags)) next.flags[id] = v;
      for (const [id, v] of Object.entries(ui)) next.ui[id] = { visible: v };
      const normalized = normalizeConfig(next, reg);
      const problems = validateConfig(normalized, reg);
      // only reject what THIS request makes invalid (a config that was already inconsistent must still be repairable)
      const before = new Set(validateConfig(current, reg));
      const introduced = problems.filter((p) => !before.has(p));
      if (introduced.length)
        throw new BadRequestException({
          code: 'INVALID_FEATURE_CONFIG',
          message: introduced,
        });
      return normalized;
    });

    if (result.changed) {
      await this.invalidate();
      for (const entry of featureAuditEntries(
        actorId,
        result.before,
        result.after,
        reg,
      )) {
        await recordSettingAuditBestEffort(this.auditLog, entry, (m, e) =>
          this.logger.error(`${m}: ${sanitizeJobError(e)}`),
        );
      }
    }
    return { changed: result.changed, ...(await this.describe()) };
  }

  /**
   * Read-modify-write under a row lock so concurrent administrators cannot overwrite each other's (different) changes.
   * The very first write has no row to lock: two first writers race on the unique key, the loser retries once against the winner's row.
   */
  private async writeLocked(
    mutate: (current: FeatureConfig) => FeatureConfig,
  ): Promise<{
    changed: boolean;
    before: FeatureConfig;
    after: FeatureConfig;
  }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.prisma.$transaction(
          async (tx: Prisma.TransactionClient) => {
            const rows = await tx.$queryRaw<
              { value: unknown }[]
            >`SELECT value FROM site_settings WHERE key = ${FEATURE_CONFIG_KEY} FOR UPDATE`;
            const current = parseStoredConfig(rows[0]?.value, this.registry);
            const wanted = mutate(current);
            if (configContentKey(wanted) === configContentKey(current))
              return { changed: false, before: current, after: current }; // no-op: no write, no audit
            const after: FeatureConfig = {
              ...wanted,
              v: 1,
              revision: current.revision + 1,
              updatedAt: new Date().toISOString(),
            };
            const value = after as unknown as Prisma.InputJsonValue;
            await tx.siteSetting.upsert({
              where: { key: FEATURE_CONFIG_KEY },
              update: { value },
              create: { key: FEATURE_CONFIG_KEY, value },
            });
            return { changed: true, before: current, after };
          },
        );
      } catch (err) {
        if (
          attempt === 0 &&
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        )
          continue;
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          throw new ConflictException({
            code: 'REVISION_CONFLICT',
            message:
              'REVISION_CONFLICT: the configuration was changed somewhere else; reload and try again',
          });
        }
        throw err;
      }
    }
    throw new ConflictException({
      code: 'REVISION_CONFLICT',
      message:
        'REVISION_CONFLICT: the configuration was changed somewhere else',
    });
  }
}
