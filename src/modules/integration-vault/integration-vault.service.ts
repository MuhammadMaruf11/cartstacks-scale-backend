import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { AuditLogService } from '../rbac/audit-log.service';
import { sanitizeJobError } from '../../jobs/job-errors';
import {
  decryptEnvelope,
  encryptEnvelope,
  envelopeKeyVersion,
  loadVaultKeyring,
  inspectVaultRuntimeConfiguration,
  VaultCryptoError,
  type VaultKeyring,
} from './vault-crypto';
import {
  CREDENTIAL_SCHEMAS,
  CredentialInputError,
  credentialSchemaFor,
  isCredentialFieldName,
  legacyPlaintextNames,
  markRowValue,
  maskCredentialValue,
  planCredentialWrite,
  resolveCredentialMap,
  validateCredentialValue,
  VAULT_KEY_PREFIX,
  vaultRowKey,
  type CredentialSchema,
} from './integration-credentials';

/** Minimal client surface (PrismaService or a transaction client) used here. */
type Client = Prisma.TransactionClient;
export const VAULT_AUDIT_MODULE = 'integrations';
const SETTING_CACHE_PREFIX = 'setting:'; // same key format SettingsService uses
/** First key of the two-key advisory lock, so vault locks cannot collide with other advisory lock users. */
const VAULT_LOCK_NAMESPACE = 'cartstacks-vault';

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * V1.1.0 Task 07 - Integration Credential Vault.
 *
 * Storage: one encrypted envelope per integration in an EXISTING table (`site_settings`, reserved key `__vault__:<integration>`;
 * no schema change). The reserved namespace is hidden from, and refused by, the generic settings API.
 * The master key is read from the environment / a secret file at startup (never from the database, never generated).
 *
 * Opt-in: `VAULT_ENABLED=true`. When it is NOT enabled nothing changes (the generic settings API keeps its old behaviour and the
 * vault endpoints answer 503). When it IS enabled an invalid or missing key makes the application fail to start.
 */
@Injectable()
export class IntegrationVaultService {
  private readonly logger = new Logger(IntegrationVaultService.name);
  /** Overridable in tests. */
  env: NodeJS.ProcessEnv = process.env;
  private ring: VaultKeyring | null = null;

  constructor(
    private readonly prisma: PrismaService,
    // TypeScript-optional (no parameter decorators; see Task 04 note). Nest injects both.
    private readonly auditLog?: AuditLogService,
    private readonly redis?: RedisService,
  ) {}

  /** Fail fast: an enabled vault with a bad key must not start (and never falls back to plaintext or a generated key). */
  onModuleInit() {
    const diagnostics = inspectVaultRuntimeConfiguration(this.env);
    this.logger.log(`Vault runtime diagnostic: ${JSON.stringify(diagnostics)}`);
    if (!diagnostics.enabled) return;
    try {
      this.ring = loadVaultKeyring(this.env);
    } catch (err) {
      const msg = err instanceof VaultCryptoError ? err.message : 'unknown error';
      throw new Error(`Integration credential vault is enabled but its configuration is invalid: ${msg}`);
    }
    this.logger.log('Integration credential vault initialized successfully.');
  }

  isActive(): boolean {
    return this.ring !== null;
  }
  /** True when the generic settings API must route / mask this setting key through the vault. */
  appliesTo(settingKey: string): boolean {
    return this.isActive() && !!credentialSchemaFor(settingKey);
  }
  maskSettingValue(settingKey: string, value: unknown): unknown {
    const schema = credentialSchemaFor(settingKey);
    return this.isActive() && schema ? maskCredentialValue(schema, value) : value;
  }

  private requireRing(): VaultKeyring {
    if (!this.ring) throw new ServiceUnavailableException('The integration credential vault is not enabled.');
    return this.ring;
  }
  private schemaFor(integration: string): CredentialSchema {
    const s = credentialSchemaFor(integration);
    if (!s) throw new NotFoundException('Unknown integration');
    return s;
  }

  // ---------------------------------------------------------------- storage primitives
  /**
   * Serialises every writer of ONE integration until its transaction ends, including the first write, when there is no row
   * that `FOR UPDATE` could lock. Must run before the transaction reads anything it will write back (READ COMMITTED: reads
   * made after the lock see the previous writer's commit). $executeRaw because the function returns `void`.
   */
  async lockIntegration(tx: Client, integration: string): Promise<void> {
    if (typeof tx.$executeRaw !== 'function') return; // in-memory fakes only; every Prisma transaction client has it
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${VAULT_LOCK_NAMESPACE}), hashtext(${integration}))`);
  }

  private decrypt(integration: string, value: unknown): Record<string, string> {
    try {
      const out = decryptEnvelope<Record<string, string>>(value, integration, this.requireRing());
      return isPlain(out) ? out : {};
    } catch (err) {
      if (err instanceof ServiceUnavailableException) throw err;
      this.logger.error(`Vault decrypt failed for "${integration}" (${err instanceof VaultCryptoError ? err.code : 'ERROR'})`);
      throw new InternalServerErrorException('Stored credentials could not be decrypted. Check the vault encryption key configuration.');
    }
  }

  private async readStored(client: Client, integration: string, lock = false) {
    const key = vaultRowKey(integration);
    if (lock) await this.lockIntegration(client, integration);
    if (lock && typeof client.$queryRaw === 'function') {
      await client.$queryRaw(Prisma.sql`SELECT id FROM site_settings WHERE key = ${key} FOR UPDATE`);
    }
    const row = await client.siteSetting.findUnique({ where: { key } });
    if (!row) return { creds: {} as Record<string, string>, kid: undefined as string | undefined, updatedAt: undefined as Date | undefined };
    return { creds: this.decrypt(integration, row.value), kid: envelopeKeyVersion(row.value), updatedAt: row.updatedAt as Date | undefined };
  }

  private async persist(client: Client, integration: string, creds: Record<string, string>) {
    const key = vaultRowKey(integration);
    if (Object.keys(creds).length === 0) {
      await client.siteSetting.deleteMany({ where: { key } });
      return;
    }
    const value = encryptEnvelope(creds, integration, this.requireRing()) as unknown as Prisma.InputJsonValue;
    await client.siteSetting.upsert({ where: { key }, update: { value }, create: { key, value } });
  }

  private async invalidate(settingKey: string) {
    try { await this.redis?.del(`${SETTING_CACHE_PREFIX}${settingKey}`); } catch { /* cache is best-effort; TTL bounds staleness */ }
  }

  private async audit(entry: { actorId: string | null; action: string; entityId: string; before?: unknown; after?: unknown }) {
    if (!this.auditLog) return;
    try {
      await this.auditLog.record({ ...entry, module: VAULT_AUDIT_MODULE });
    } catch (err) {
      this.logger.error(`audit write failed for ${entry.action} (${entry.entityId}): ${sanitizeJobError(err)}`);
    }
  }

  // ---------------------------------------------------------------- compatibility adapter for the generic settings API
  /**
   * Called by SettingsService INSIDE its transaction when an admin form saves a credential-bearing setting. Encrypts new
   * credential values into the vault and returns the value to store in site_settings (credential fields = mask / untouched
   * legacy plaintext / absent; never new plaintext). Throws before any write for an invalid value or an unauthorised role.
   */
  async writeSettingValue(
    tx: Client,
    settingKey: string,
    incoming: unknown,
    existingRowValue: unknown,
    role: string | undefined,
    actorId: string | null,
  ): Promise<{ storedValue: unknown; afterCommit: () => Promise<void> }> {
    const schema = this.schemaFor(settingKey);
    const cur = await this.readStored(tx, schema.integration, true);
    let plan: ReturnType<typeof planCredentialWrite>;
    try {
      plan = planCredentialWrite(schema, incoming, existingRowValue, new Set(Object.keys(cur.creds)));
    } catch (err) {
      if (err instanceof CredentialInputError) throw new BadRequestException(err.message);
      throw err;
    }
    const setNames = Object.keys(plan.set);
    const changed = [...setNames, ...plan.remove];
    if (changed.length === 0) return { storedValue: plan.storedValue, afterCommit: () => Promise.resolve() };
    if (role !== 'SUPER_ADMIN') throw new ForbiddenException('Only a Super Admin can change integration credentials.');

    const known = new Set([...Object.keys(cur.creds), ...legacyPlaintextNames(schema, existingRowValue)]);
    const next = { ...cur.creds, ...plan.set };
    for (const r of plan.remove) delete next[r];
    await this.persist(tx, schema.integration, next);

    const action = setNames.length === 0 ? 'integration_credential.delete' : setNames.every((n) => !known.has(n)) && plan.remove.length === 0 ? 'integration_credential.set' : 'integration_credential.update';
    const kid = this.requireRing().active.kid;
    return {
      storedValue: plan.storedValue,
      afterCommit: () =>
        this.audit({
          actorId, action, entityId: schema.integration,
          before: { configuredFields: Object.keys(cur.creds).sort() },
          after: { configuredFields: Object.keys(next).sort(), changedFields: [...changed].sort(), keyVersion: kid, valuesRecorded: false },
        }),
    };
  }

  /** Deleting the whole setting also removes its vault blob (otherwise "deleted" credentials would stay encrypted in the table). */
  async deleteIntegration(tx: Client, settingKey: string, actorId: string | null): Promise<() => Promise<void>> {
    const schema = this.schemaFor(settingKey);
    const cur = await this.readStored(tx, schema.integration, true);
    if (Object.keys(cur.creds).length === 0) return () => Promise.resolve();
    await tx.siteSetting.deleteMany({ where: { key: vaultRowKey(schema.integration) } });
    return () =>
      this.audit({
        actorId, action: 'integration_credential.delete', entityId: schema.integration,
        before: { configuredFields: Object.keys(cur.creds).sort() },
        after: { configuredFields: [], changedFields: Object.keys(cur.creds).sort(), valuesRecorded: false },
      });
  }

  // ---------------------------------------------------------------- vault API (Super Admin only; see the controller)
  /** Names + metadata only. Never a value, never a mask of a value. */
  async status(integration: string) {
    const schema = this.schemaFor(integration);
    const ring = this.requireRing();
    const cur = await this.readStored(this.prisma, schema.integration);
    const row = await this.prisma.siteSetting.findUnique({ where: { key: schema.integration }, select: { value: true } });
    return {
      integration: schema.integration,
      vaultEnabled: true,
      configured: Object.keys(cur.creds).sort(),
      legacyPlaintext: legacyPlaintextNames(schema, row?.value).sort(), // un-migrated plaintext still stored in the settings row (names only)
      keyVersion: cur.kid ?? null,
      activeKeyVersion: ring.active.kid,
      updatedAt: cur.updatedAt ?? null,
    };
  }
  async statusAll() {
    this.requireRing();
    return Promise.all(Object.keys(CREDENTIAL_SCHEMAS).map((i) => this.status(i)));
  }

  /**
   * Set / replace / delete credentials. `changes[name]`: string = set, null | '' = delete; names not mentioned are PRESERVED.
   * Atomic: the previous encrypted blob stays untouched unless the whole change is saved (one transaction); a rotation can
   * therefore never leave the integration without its old working credential.
   */
  async mutate(integration: string, changes: Record<string, unknown>, actorId: string | null, kind: 'set' | 'rotate' | 'delete' = 'set') {
    const schema = this.schemaFor(integration);
    this.requireRing();
    if (!isPlain(changes) || Object.keys(changes).length === 0) throw new BadRequestException('No credential fields were provided.');
    const normalised: Record<string, string | null> = {};
    for (const [name, raw] of Object.entries(changes)) {
      if (!isCredentialFieldName(schema, name)) throw new BadRequestException('Unknown credential field for this integration.');
      if (raw === null || raw === '') { normalised[name] = null; continue; }
      try { normalised[name] = validateCredentialValue(raw); } catch (e) { throw new BadRequestException(e instanceof CredentialInputError ? e.message : 'Invalid credential value.'); }
    }
    const names = Object.keys(normalised);
    const result = await this.prisma.$transaction(async (tx: Client) => {
      const cur = await this.readStored(tx, integration, true);
      const row = await tx.siteSetting.findUnique({ where: { key: integration } });
      const legacy = new Set(legacyPlaintextNames(schema, row?.value));
      if (kind === 'rotate') {
        for (const n of names) if (!cur.creds[n] && !legacy.has(n)) throw new ConflictException('This credential is not configured yet; set it instead of rotating it.');
      }
      const next = { ...cur.creds };
      for (const [n, v] of Object.entries(normalised)) { if (v === null) delete next[n]; else next[n] = v; }
      await this.persist(tx, integration, next);
      // keep the settings row's marker in step so the admin page shows the right "configured" state (no plaintext is written)
      if (row) {
        const marked = markRowValue(schema, row.value, normalised);
        if (marked.changed) await tx.siteSetting.update({ where: { key: integration }, data: { value: marked.value as Prisma.InputJsonValue } });
      }
      return { before: Object.keys(cur.creds).sort(), after: Object.keys(next).sort(), existed: names.filter((n) => !!cur.creds[n] || legacy.has(n)) };
    });
    await this.invalidate(integration);
    const kid = this.requireRing().active.kid;
    const deletes = names.filter((n) => normalised[n] === null);
    const action =
      kind === 'rotate' ? 'integration_credential.rotate'
      : deletes.length === names.length ? 'integration_credential.delete'
      : result.existed.length === 0 ? 'integration_credential.set' : 'integration_credential.update';
    await this.audit({
      actorId, action, entityId: integration,
      before: { configuredFields: result.before },
      after: { configuredFields: result.after, changedFields: [...names].sort(), keyVersion: kid, valuesRecorded: false },
    });
    return { integration, changedFields: [...names].sort(), configured: result.after, keyVersion: kid };
  }

  /** Re-encrypts every vault blob under the ACTIVE key (after VAULT_ENCRYPTION_KEY(_VERSION) was rotated). Idempotent. */
  async rekey(actorId: string | null) {
    const ring = this.requireRing();
    const rows: Array<{ key: string }> = await this.prisma.siteSetting.findMany({ where: { key: { startsWith: VAULT_KEY_PREFIX } } });
    let rekeyed = 0, skipped = 0;
    const failed: string[] = [];
    for (const { key } of rows) {
      const integration = key.slice(VAULT_KEY_PREFIX.length);
      try {
        // one transaction per row: a failure stays isolated, and the list above is only used for the KEYS (its values may be stale)
        const outcome = await this.prisma.$transaction(async (tx: Client) => {
          await this.lockIntegration(tx, integration);
          if (typeof tx.$queryRaw === 'function') await tx.$queryRaw(Prisma.sql`SELECT id FROM site_settings WHERE key = ${key} FOR UPDATE`);
          const current = await tx.siteSetting.findUnique({ where: { key } });
          if (!current || envelopeKeyVersion(current.value) === ring.active.kid) return 'skipped';
          const creds = this.decrypt(integration, current.value);
          const fresh = encryptEnvelope(creds, integration, ring);
          const check = decryptEnvelope<Record<string, string>>(fresh, integration, ring); // verify before replacing the old blob
          if (JSON.stringify(check) !== JSON.stringify(creds)) throw new Error('verification failed');
          // compare-and-swap: replace only the exact blob that was just read
          const { count } = await tx.siteSetting.updateMany({
            where: { key, value: { equals: current.value as Prisma.InputJsonValue } },
            data: { value: fresh as unknown as Prisma.InputJsonValue },
          });
          if (count !== 1) throw new Error('blob changed during rekey');
          return 'rekeyed';
        });
        if (outcome === 'rekeyed') rekeyed++; else skipped++;
      } catch {
        failed.push(integration); // the stored blob is untouched; running rekey again retries it
      }
    }
    await this.audit({
      actorId, action: 'integration_credential.rekey', entityId: 'vault',
      after: { total: rows.length, rekeyed, skipped, failed, keyVersion: ring.active.kid, valuesRecorded: false },
    });
    return { total: rows.length, rekeyed, skipped, failed, activeKeyVersion: ring.active.kid };
  }

  // ---------------------------------------------------------------- server-side consumers (never exposed through an API)
  /**
   * Plaintext credentials for a backend integration client. Vault values overlay legacy plaintext that has not been migrated
   * yet, so existing deployments keep working. If a vault blob exists but the vault is not enabled this THROWS (it never
   * silently returns a partial / plaintext view).
   */
  async resolve(integration: string): Promise<Record<string, string>> {
    const schema = this.schemaFor(integration);
    const row = await this.prisma.siteSetting.findUnique({ where: { key: integration }, select: { value: true } });
    let vaulted: Record<string, string> = {};
    if (this.isActive()) {
      vaulted = (await this.readStored(this.prisma, integration)).creds;
    } else {
      const blob = await this.prisma.siteSetting.findUnique({ where: { key: vaultRowKey(integration) }, select: { key: true } });
      if (blob) throw new ServiceUnavailableException('Credentials for this integration are stored in the vault, which is not enabled.');
    }
    return resolveCredentialMap(schema, row?.value, vaulted);
  }
}
