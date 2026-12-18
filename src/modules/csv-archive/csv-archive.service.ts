/* eslint-disable @typescript-eslint/no-explicit-any */
import { promises as fs } from 'node:fs';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { OrderStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditLogService } from '../rbac/audit-log.service';
import { CsvArchiveError, DEFAULT_ENGINE_CONFIG, generateArchive, planSelection } from './csv-archive.engine';
import type { ArchiveSelection, EngineConfig } from './csv-archive.engine';
import { DEFAULT_SNAPSHOT_TIMEOUT_MS, PrismaCsvArchiveStore, dayStart, nextDayStart } from './csv-archive.prisma-store';
import { validateSelection, isRealDay } from './csv-archive.selection';
import { CsvArchiveStorage, StorageError, isValidCode, resolveRoot } from './csv-archive.storage';
import { ARCHIVE_TABLES, CSV_ARCHIVE_FORMAT_VERSION } from './csv-archive.tables';
import { join } from 'node:path';
import { fingerprintOf } from '../../common/integrity/archive-verification';
import { VerificationStore, effectiveFor } from '../../common/integrity/verification-store';

/** Environment label and database NAME only: never the host, user, password or any other part of the connection string. */
export function safeSource(env: NodeJS.ProcessEnv = process.env): { environment: string | null; database: string | null } {
  const environment = (env.APP_ENV || env.NODE_ENV || '').trim() || null;
  let database: string | null = null;
  try {
    const name = decodeURIComponent(new URL(env.DATABASE_URL ?? '').pathname.replace(/^\//, ''));
    database = /^[A-Za-z0-9_.-]{1,63}$/.test(name) ? name : null;
  } catch { database = null; }
  return { environment, database };
}

/** Upper bound for the one database transaction that holds the snapshot (ms). 30 s .. 60 min; default 10 min. */
export function snapshotTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const x = Number(env.CSV_ARCHIVE_SNAPSHOT_TIMEOUT_MS);
  return Number.isFinite(x) && x >= 30_000 ? Math.min(Math.floor(x), 60 * 60 * 1000) : DEFAULT_SNAPSHOT_TIMEOUT_MS;
}

export function engineConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const n = (v: string | undefined, d: number, lo: number, hi: number) => { const x = Number(v); return Number.isFinite(x) && x >= lo ? Math.min(Math.floor(x), hi) : d; };
  return {
    ...DEFAULT_ENGINE_CONFIG,
    maxOrders: n(env.CSV_ARCHIVE_MAX_ORDERS, DEFAULT_ENGINE_CONFIG.maxOrders, 1, 100000),
    chunkSize: n(env.CSV_ARCHIVE_CHUNK_SIZE, DEFAULT_ENGINE_CONFIG.chunkSize, 10, 2000),
  };
}

@Injectable()
export class CsvArchiveService {
  private readonly logger = new Logger(CsvArchiveService.name);
  private readonly store: PrismaCsvArchiveStore;
  private readonly storage: CsvArchiveStorage;
  private readonly cfg: EngineConfig;
  /** 09CB: read-only view of verification results (the verification service owns writing them) */
  private readonly vstore: VerificationStore;

  constructor(private readonly prisma: PrismaService, private readonly auditLog: AuditLogService) {
    this.store = new PrismaCsvArchiveStore(prisma, snapshotTimeoutFromEnv());
    this.storage = new CsvArchiveStorage(resolveRoot());
    this.cfg = engineConfigFromEnv();
    this.vstore = new VerificationStore(join(this.storage.root, '.verification'));
  }

  private async audit(entry: { actorId: string; action: string; entityId: string; after?: unknown }) {
    try { await this.auditLog.record({ ...entry, module: 'csv-archive' }); }
    catch (err) { this.logger.warn(`Audit write failed (${entry.action}): ${err instanceof Error ? err.message : err}`); }
  }

  private fail(e: unknown): never {
    if (e instanceof CsvArchiveError) {
      const body = { message: e.message, issues: e.issues };
      if (e.kind === 'BAD_REQUEST') throw new BadRequestException(e.message);
      if (e.kind === 'CHANGED') throw new ConflictException(e.message);
      if (e.kind === 'TOO_LARGE' || e.kind === 'INCONSISTENT') throw new UnprocessableEntityException(body);
      throw new ServiceUnavailableException(e.message);
    }
    if (e instanceof StorageError) {
      if (e.kind === 'LOCKED') throw new ConflictException(e.message);
      if (e.kind === 'NOT_FOUND') throw new NotFoundException(e.message);
      throw new ServiceUnavailableException(e.message);
    }
    throw e;
  }

  private selection(raw: any): ArchiveSelection {
    try { return validateSelection(raw, Object.values(OrderStatus)); } catch (e) { return this.fail(e); }
  }

  /** Limits, the format version and whether the storage location is usable. Never returns a file-system path. */
  async overview() {
    let storage: { writable: boolean; freeBytes: number | null } = { writable: true, freeBytes: null };
    try { await this.storage.ensureWritable(); storage.freeBytes = await this.storage.freeBytes(); } catch { storage = { writable: false, freeBytes: null }; }
    return {
      formatVersion: CSV_ARCHIVE_FORMAT_VERSION,
      limits: { maxOrdersPerArchive: this.cfg.maxOrders, maxSelectedOrders: 1000 },
      storage,
      files: ARCHIVE_TABLES.map((d) => ({ name: d.file, entity: d.entity, partial: d.partial })),
      statuses: Object.values(OrderStatus),
      dateBasis: 'Dates are UTC calendar days on the order creation time; both ends are inclusive.',
    };
  }

  /** Orders the admin can pick from (minimal columns; deleted orders never appear). */
  async listOrders(q: { page?: number; limit?: number; status?: string; search?: string; createdFrom?: string; createdTo?: string }) {
    const take = Math.min(Math.max(q.limit ?? 25, 1), 100);
    const page = Math.max(q.page ?? 1, 1);
    const where: any = { deletedAt: null };
    if (q.status) { if (!(Object.values(OrderStatus) as string[]).includes(q.status)) throw new BadRequestException('Unknown order status.'); where.status = q.status; }
    const createdAt: any = {};
    if (q.createdFrom) { if (!isRealDay(q.createdFrom)) throw new BadRequestException('The start date must be a real date (YYYY-MM-DD).'); createdAt.gte = dayStart(q.createdFrom); }
    if (q.createdTo) { if (!isRealDay(q.createdTo)) throw new BadRequestException('The end date must be a real date (YYYY-MM-DD).'); createdAt.lt = nextDayStart(q.createdTo); }
    if (Object.keys(createdAt).length) where.createdAt = createdAt;
    const search = (q.search ?? '').trim().slice(0, 64);
    if (search) where.orderNumber = { contains: search, mode: 'insensitive' };
    const [items, total] = await Promise.all([
      this.prisma.order.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * take, take, select: { id: true, orderNumber: true, status: true, paymentStatus: true, total: true, createdAt: true, offloadedAt: true } }),
      this.prisma.order.count({ where }),
    ]);
    return { items: items.map((o: any) => ({ id: o.id, orderNumber: o.orderNumber, status: o.status, paymentStatus: o.paymentStatus, total: String(o.total), createdAt: o.createdAt, offloaded: !!o.offloadedAt })), total, page, limit: take };
  }

  /** What the selection would export. Read-only; nothing is written anywhere. */
  async preview(rawSelection: any) {
    const selection = this.selection(rawSelection);
    try {
      const plan = await this.store.withSnapshot((reader) => planSelection(reader, selection, this.cfg));
      return { selection, orders: plan.summary.eligibleOrders, expectedRecords: plan.summary.expectedCounts, excluded: plan.summary.excluded, exclusions: plan.exclusions, blockers: plan.blockers, canCreate: plan.blockers.length === 0 };
    } catch (e) { return this.fail(e); }
  }

  async create(dto: { selection: any; confirm: boolean; expectedOrders?: number }, actorId: string) {
    if (dto.confirm !== true) throw new BadRequestException('Confirm the archive before it is generated.');
    const selection = this.selection(dto.selection);
    try {
      const out = await generateArchive({ store: this.store, storage: this.storage, now: () => new Date(), cfg: this.cfg, source: safeSource() }, { selection, actorId, expectedOrders: dto.expectedOrders });
      await this.audit({ actorId, action: 'csv_archive.create', entityId: out.code, after: { code: out.code, mode: selection.mode, filters: selection.mode === 'FILTER' ? { createdFrom: selection.createdFrom ?? null, createdTo: selection.createdTo ?? null, status: selection.status ?? null } : { selectedOrders: selection.orderIds?.length ?? 0 }, totals: out.manifest.totals, bytes: out.bytes, checksum: out.integrity.checksum.status === 'GENERATED' ? { algorithm: out.integrity.checksum.algorithm, sha256: out.integrity.checksum.value } : { status: 'NOT_AVAILABLE' }, warnings: out.manifest.warnings.map((w) => w.code) } });
      return { code: out.code, bytes: out.bytes, manifest: out.manifest, integrity: out.integrity, ...(out.integrityWarning ? { integrityWarning: out.integrityWarning } : {}) };
    } catch (e) {
      // a failed run leaves nothing behind (the engine removes its work folder); the attempt is recorded without any order data
      if (!(e instanceof StorageError && e.kind === 'LOCKED')) await this.audit({ actorId, action: 'csv_archive.failed', entityId: 'csv-archive', after: { mode: selection.mode, reason: e instanceof CsvArchiveError ? e.kind : e instanceof StorageError ? e.kind : 'ERROR', message: e instanceof Error ? e.message.slice(0, 300) : 'error' } });
      if (!(e instanceof CsvArchiveError || e instanceof StorageError)) this.logger.error(`CSV archive failed: ${e instanceof Error ? e.message : e}`);
      return e instanceof CsvArchiveError || e instanceof StorageError ? this.fail(e) : this.unexpected();
    }
  }

  private unexpected(): never { throw new ServiceUnavailableException('The archive could not be generated. Nothing was stored and no order data was changed.'); }

  async list(page = 1, limit = 20) {
    try {
      const r = await this.storage.list(page, limit);
      const items = await Promise.all(r.items.map(async (i) => this.summary({ ...i, integrity: (await effectiveFor(this.vstore, i.code, i.integrity, { bytes: i.bytes, mtimeMs: Math.trunc(Date.parse(i.mtime)), ctimeMs: Number.isFinite(i.ctimeMs) ? Math.trunc(i.ctimeMs) : null })).integrity })));
      return { items, total: r.total, page: Math.max(page, 1), limit: Math.min(Math.max(limit, 1), 100) };
    } catch (e) { return this.fail(e); }
  }

  private summary(i: { code: string; bytes: number; mtime: string; manifest: any; readable: boolean; integrity: any }) {
    const m = i.manifest;
    return {
      code: i.code, bytes: i.bytes, readable: i.readable, createdAt: m?.createdAt ?? i.mtime, formatVersion: m?.formatVersion ?? null,
      selection: m?.selection ?? null, exportedOrderDateRange: m?.exportedOrderDateRange ?? null, totals: m?.totals ?? null,
      warnings: (m?.warnings ?? []).length, exclusions: (m?.exclusions ?? []).length, verified: i.integrity?.verified === true, integrity: i.integrity, createdBy: m?.createdBy ?? null,
    };
  }

  async get(code: string) {
    if (!isValidCode(code)) throw new NotFoundException('Archive not found');
    try {
      if (!(await this.storage.exists(code))) throw new NotFoundException('Archive not found');
      const manifest = await this.storage.readManifest(code);
      // 09CA: the manifest of an archive made before 09CA keeps its legacy `integrity` block; the archive-level record is added next to it.
      const st = await fs.lstat(this.storage.pathOf(code)).catch(() => null);
      const base = (await this.storage.readIntegrity(code)).integrity;
      const eff = await effectiveFor(this.vstore, code, base, st && st.isFile() ? fingerprintOf(st) : null);
      return { ...manifest, archiveIntegrity: eff.integrity };
    } catch (e) { if (e instanceof NotFoundException) throw e; throw new UnprocessableEntityException('This archive file could not be read.'); }
  }

  /** Audited BEFORE the first byte is sent. Returns the stream for the controller to pipe. */
  async download(code: string, actorId: string) {
    if (!isValidCode(code)) throw new NotFoundException('Archive not found');
    try {
      const d = await this.storage.openDownload(code);
      await this.audit({ actorId, action: 'csv_archive.download', entityId: code, after: { bytes: d.bytes } });
      return d;
    } catch (e) { return this.fail(e); }
  }
}
