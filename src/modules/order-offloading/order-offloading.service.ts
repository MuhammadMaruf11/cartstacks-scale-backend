import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import * as path from 'node:path';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditLogService } from '../rbac/audit-log.service';
import { OffloadEngine, OffloadError } from './offload.engine';
import { readPackageCsv } from './offload.package';
import { PrismaOffloadStore } from './offload.prisma-store';
import { LocalOffloadStorage, OffloadStorageError, type OffloadStorage } from './offload.storage';
import { MANUAL_MIN_AGE_DAYS, SETTINGS_KEY, ageCutoff, evaluateEligibility, normalizeSettings, sha256Hex, type OffloadSettings } from './offload.util';

const ADVISORY_LOCK_KEY = 7310920042; // unique to the auto-offload job
const STALE_BUILDING_MS = 30 * 60 * 1000;
const errClass = (e: unknown) => (e instanceof Error ? e.name : 'error');

@Injectable()
export class OrderOffloadingService {
  private readonly logger = new Logger(OrderOffloadingService.name);
  private readonly store: PrismaOffloadStore;
  private readonly storage: OffloadStorage;
  /** PHASE 07B: optional second archive location (ORDER_OFFLOAD_SECONDARY_DIR). null = not configured / unusable. */
  private readonly secondary: OffloadStorage | null;
  private readonly secondaryProblem: string | null;
  private readonly engine: OffloadEngine;
  private autoBusy = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly audit: AuditLogService,
  ) {
    this.store = new PrismaOffloadStore(prisma);
    this.storage = new LocalOffloadStorage(this.storageRoot(), 'primary storage');
    const sec = this.secondaryRoot();
    this.secondaryProblem = sec.problem;
    this.secondary = sec.root ? new LocalOffloadStorage(sec.root, 'secondary storage') : null;
    this.engine = new OffloadEngine({
      store: this.store,
      storage: this.storage,
      secondary: this.secondary,
      minFreeBytes: this.minFreeBytes(),
      log: { warn: (m) => this.logger.warn(m), error: (m) => this.logger.error(m) },
    });
  }

  /** Same server-storage approach as database backups: a directory on the persistent disk (BACKUP_DIR), own sub-folder. */
  private storageRoot(): string {
    const env = (k: string) => this.config.get<string>(k) ?? process.env[k];
    return env('ORDER_OFFLOAD_DIR') || path.join(env('BACKUP_DIR') || '/var/backups/bikubuy', 'order-offload');
  }

  /**
   * Optional second location. It must be a different directory from the primary one (a copy on the same folder protects
   * nothing). When the value is set but unusable, it is reported on the screen and treated as NOT configured, never ignored.
   */
  private secondaryRoot(): { root: string | null; problem: string | null } {
    const env = (k: string) => this.config.get<string>(k) ?? process.env[k];
    const raw = (env('ORDER_OFFLOAD_SECONDARY_DIR') ?? '').trim();
    if (!raw) return { root: null, problem: null };
    const a = path.resolve(this.storageRoot());
    const b = path.resolve(raw);
    const inside = (x: string, y: string) => x === y || x.startsWith(y + path.sep);
    if (inside(a, b) || inside(b, a)) {
      return { root: null, problem: 'ORDER_OFFLOAD_SECONDARY_DIR must be a different folder from the primary archive folder (not the same or nested).' };
    }
    return { root: b, problem: null };
  }

  /** Free space every location must keep after a package is written (ORDER_OFFLOAD_MIN_FREE_MB, default 200). */
  private minFreeBytes(): number {
    const raw = Number(this.config.get<string>('ORDER_OFFLOAD_MIN_FREE_MB') ?? process.env.ORDER_OFFLOAD_MIN_FREE_MB);
    return (Number.isFinite(raw) && raw >= 0 ? raw : 200) * 1024 * 1024;
  }

  /** Housekeeping for the scheduler: runs every tick, independent of the automatic-offload switch. Never throws. */
  async cleanupStale() {
    try {
      const r = await this.engine.cleanupStaleBuilding(new Date(Date.now() - STALE_BUILDING_MS));
      if (r.markedFailed || r.filesRemoved || r.errors) this.logger.log(`archive cleanup: ${JSON.stringify(r)}`);
      return r;
    } catch (e) {
      this.logger.error(`archive cleanup failed: ${errClass(e)}`);
      return null;
    }
  }

  /** Storage health shown on the admin screen. Never exposes server paths. */
  async storageStatus() {
    const [primary, secondary] = await Promise.all([this.storage.probe(), this.secondary ? this.secondary.probe() : Promise.resolve(null)]);
    const configured = !!this.secondary;
    const min = this.minFreeBytes();
    const withSpace = <T extends { freeBytes?: number | null }>(p: T) => ({ ...p, minFreeBytes: min, spaceStatus: (p.freeBytes == null ? 'unknown' : p.freeBytes < min ? 'low' : 'ok') as 'ok' | 'low' | 'unknown' });
    const dualProtected = configured && primary.writable && !!secondary?.writable;
    return {
      primary: withSpace(primary),
      secondary: { configured, ...(secondary ? withSpace(secondary) : { writable: false, location: 'secondary storage' }), ...(this.secondaryProblem ? { error: this.secondaryProblem } : {}) },
      dualProtected,
      copiesPerPackage: configured ? 2 : 1,
      warning: !configured
        ? 'Secondary archive storage is NOT configured. Archived order items have only ONE copy, on this server. If that disk is lost, they are lost permanently.'
        : !dualProtected
          ? 'A storage location is not writable right now. New packages cannot be saved in both locations, so no order data will be removed until it is fixed.'
          : null,
    };
  }

  // ------------------------------------------------------------------------------------------------ settings
  async getSettings(): Promise<OffloadSettings> {
    const row = await this.prisma.siteSetting.findUnique({ where: { key: SETTINGS_KEY } });
    return normalizeSettings(row?.value);
  }

  async updateSettings(input: OffloadSettings, actorId: string) {
    const before = await this.getSettings();
    const after = normalizeSettings({ ...input, enabled: input.enabled === true });
    await this.prisma.siteSetting.upsert({
      where: { key: SETTINGS_KEY },
      create: { key: SETTINGS_KEY, value: after as unknown as Prisma.InputJsonValue },
      update: { value: after as unknown as Prisma.InputJsonValue },
    });
    await this.audit.record({ actorId, action: 'order_offloading.settings_update', module: 'order-offloading', before, after });
    return after;
  }

  async overview() {
    const [settings, counts, status] = await Promise.all([this.getSettings(), this.store.statusCounts(), this.storageStatus()]);
    // `storage` keeps its previous shape (writable/location/error of the primary) so older clients keep working
    return { settings, counts, storage: status.primary, storageStatus: status, rules: { minAgeFloorDays: MANUAL_MIN_AGE_DAYS } };
  }

  // ------------------------------------------------------------------------------------------------ selection
  async selectableOrders(q: { page?: number; limit?: number; status?: string; search?: string; olderThan?: string }) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 25;
    const settings = await this.getSettings();
    const now = new Date();
    const res = await this.store.listOrdersPage({ page, limit, status: q.status, search: q.search, olderThan: q.olderThan ? new Date(q.olderThan) : undefined });
    return {
      data: res.rows.map((r) => {
        const v = evaluateEligibility(r.facts, now, MANUAL_MIN_AGE_DAYS);
        const auto = evaluateEligibility(r.facts, now, settings.minAgeDays);
        return {
          id: r.facts.id, orderNumber: r.facts.orderNumber, status: r.facts.status, paymentStatus: r.facts.paymentStatus, total: r.total,
          customerName: r.customerName, platform: r.platform, itemCount: r.facts.itemCount, createdAt: r.facts.createdAt, updatedAt: r.facts.updatedAt,
          eligible: v.eligible, reasons: v.reasons, autoEligible: auto.eligible,
        };
      }),
      meta: { total: res.total, page, limit, totalPages: Math.max(1, Math.ceil(res.total / limit)) },
    };
  }

  // ------------------------------------------------------------------------------------------------ operations
  private wrap<T>(fn: () => Promise<T>): Promise<T> {
    return fn().catch((e) => {
      if (e instanceof OffloadError) {
        if (e.kind === 'NOT_FOUND') throw new NotFoundException(e.message);
        if (e.kind === 'CONFLICT') throw new ConflictException(e.message);
        if (e.kind === 'UNAVAILABLE') throw new ServiceUnavailableException(e.message);
        throw new BadRequestException(e.message);
      }
      throw e;
    });
  }

  createPackage(input: { orderIds: string[]; offload: boolean }, actorId: string) {
    return this.wrap(async () => {
      const result = await this.engine.createPackage({ orderIds: input.orderIds, offload: input.offload, trigger: 'MANUAL', actorId });
      await this.audit.record({
        actorId, action: input.offload ? 'order_offloading.offload' : 'order_offloading.export', module: 'order-offloading', entityId: result.packageId,
        after: { packageCode: result.packageCode, status: result.status, counts: result.counts },
      }).catch((e) => this.logger.warn(`audit write failed: ${errClass(e)}`));
      return result;
    });
  }

  offloadPackage(packageId: string, actorId: string) {
    return this.wrap(async () => {
      const r = await this.engine.offloadPackage(packageId, actorId);
      await this.audit.record({ actorId, action: 'order_offloading.offload', module: 'order-offloading', entityId: packageId, after: { status: r.status, counts: r.counts } }).catch(() => undefined);
      return r;
    });
  }

  restorePackage(packageId: string, orderIds: string[] | undefined, actorId: string) {
    return this.wrap(async () => {
      const r = await this.engine.restorePackage({ packageId, orderIds, actorId });
      await this.audit.record({
        actorId, action: 'order_offloading.restore', module: 'order-offloading', entityId: packageId,
        after: { scope: orderIds?.length ? 'selected' : 'full', status: r.status, counts: r.counts, aborted: !!r.aborted },
      }).catch(() => undefined);
      return r;
    });
  }

  verify(packageId: string) {
    return this.wrap(() => this.engine.verifyPackageById(packageId));
  }

  // ------------------------------------------------------------------------------------------------ index / download
  async listPackages(q: { page?: number; limit?: number; status?: string; search?: string }) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    const res = await this.store.listPackages({ page, limit, status: q.status, search: q.search });
    return { data: res.rows, meta: { total: res.total, page, limit, totalPages: Math.max(1, Math.ceil(res.total / limit)) } };
  }

  async getPackage(id: string) {
    const pkg = await this.store.getPackage(id);
    if (!pkg) throw new NotFoundException('Package not found.');
    const entries = await this.store.listEntries(id);
    return { ...pkg, entries };
  }

  async listRuns(limit = 30) {
    return this.store.listRuns(Math.min(100, Math.max(1, limit)));
  }

  /** Reads the package, re-checks it against the checksum in the index, and returns the requested file. */
  async download(id: string, format: 'zip' | 'csv', file: 'orders' | 'items' | 'payments', actorId: string) {
    const pkg = await this.store.getPackage(id);
    if (!pkg) throw new NotFoundException('Package not found.');
    if (!pkg.storageKey || !pkg.sha256 || pkg.status === 'FAILED' || pkg.status === 'BUILDING') throw new ConflictException('This package has no downloadable file.');
    // primary first; a secondary copy is used only if the primary fails its checksum/read AND the secondary matches the
    // recorded checksum. The source is recorded in the audit log and sent in a response header, never silent.
    let buf: Buffer | null = null;
    let source: 'PRIMARY' | 'SECONDARY' = 'PRIMARY';
    let readError: string | null = null;
    for (const [name, st] of [['PRIMARY', this.storage], ['SECONDARY', this.secondary]] as const) {
      if (!st) continue;
      try {
        const b = await st.get(pkg.storageKey);
        if (sha256Hex(b) === pkg.sha256) { buf = b; source = name; break; }
        readError ??= 'checksum';
      } catch (e) {
        readError ??= e instanceof OffloadStorageError ? e.message : 'The package file could not be read.';
      }
    }
    if (!buf) {
      if (readError === 'checksum') throw new ConflictException('The stored package file does not match its recorded checksum and was not sent. Verify the package and restore it from a copy.');
      throw new ServiceUnavailableException(readError ?? 'The package file could not be read.');
    }
    if (source === 'SECONDARY') this.logger.warn(`download of package ${pkg.code} served from the verified secondary copy`);
    await this.audit.record({ actorId, action: 'order_offloading.download', module: 'order-offloading', entityId: id, after: { format, file: format === 'csv' ? file : undefined, source } }).catch(() => undefined);
    if (format === 'zip') return { body: buf, fileName: `${pkg.code}.zip`, contentType: 'application/zip', source };
    return { body: readPackageCsv(buf, file), fileName: `${pkg.code}-${file}.csv`, contentType: 'text/csv; charset=utf-8', source };
  }

  // ------------------------------------------------------------------------------------------------ automatic run
  /** One automatic pass (scheduler or the "run now" button). Never throws into the scheduler. */
  async runAuto(actorId: string | null, opts: { force?: boolean } = {}) {
    if (this.autoBusy) throw new ConflictException('An automatic offload run is already in progress.');
    this.autoBusy = true;
    try {
      const settings = await this.getSettings();
      if (!settings.enabled) return { ran: false, reason: 'DISABLED', considered: 0, eligible: 0, result: null };
      // one run at a time across instances: advisory lock held by a short-lived outer transaction for the whole pass
      return await this.prisma.$transaction(
        async (tx) => {
          const got: Array<{ locked: boolean }> = await tx.$queryRaw(Prisma.sql`SELECT pg_try_advisory_xact_lock(${ADVISORY_LOCK_KEY}::bigint) AS locked`);
          if (!got[0]?.locked) return { ran: false, reason: 'ANOTHER_INSTANCE_RUNNING', considered: 0, eligible: 0, result: null };
          const out = await this.engine.runAuto(settings);
          if (out.result) {
            await this.audit.record({ actorId, action: 'order_offloading.auto_run', module: 'order-offloading', entityId: out.result.packageId, after: { status: out.result.status, counts: out.result.counts } }).catch(() => undefined);
          }
          return out;
        },
        { timeout: 15 * 60 * 1000, maxWait: 10_000 },
      );
    } finally {
      this.autoBusy = false;
    }
  }

  /** Candidate preview for the settings screen: what the next automatic run would take (read-only). */
  async autoPreview() {
    const settings = await this.getSettings();
    const now = new Date();
    const ids = await this.store.findAutoCandidates(ageCutoff(now, settings.minAgeDays), 500);
    const facts = await this.store.loadFacts(ids);
    const eligible = ids.filter((id) => { const f = facts.get(id); return !!f && evaluateEligibility(f, now, settings.minAgeDays).eligible; });
    return { enabled: settings.enabled, minAgeDays: settings.minAgeDays, batchSize: settings.batchSize, candidatesChecked: ids.length, eligibleCount: eligible.length, nextBatchSize: Math.min(eligible.length, settings.batchSize), cappedAt500: ids.length === 500 };
  }
}
