/**
 * PHASE 09A — the CSV archive engine. No Nest / Prisma imports: it works against a `CsvArchiveStore` (read-only queries) and the
 * local `CsvArchiveStorage`, so every rule below is testable with an in-memory store and a temp directory.
 *
 * EXPORT ONLY. The store interface has no write method at all: nothing here can create, change or delete an order, an item, a
 * payment, an invoice, stock or any other record. Phase 07 offloading is neither used nor changed.
 *
 * ONE SNAPSHOT: everything that ends up in the CSV files (the selection count, every order chunk, every related row and every
 * reference row) is read inside a single `store.withSnapshot(...)` call, i.e. one database snapshot. The store has no way to read
 * outside a snapshot, so two files can never come from different moments. If the snapshot cannot be held until the last row is
 * read, or what was read is not internally consistent, the archive FAILS and nothing is stored.
 *
 * Memory is flat: orders are read in keyset pages (createdAt, id) of `chunkSize`; each page's rows are written straight to a CSV
 * file on disk; the ZIP is then built (after the snapshot is closed) by streaming those files. Only the ids of the referenced
 * records (bounded by the number of exported rows) and a few counters are kept in memory.
 */
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { encodeHeader, encodeRow, newEncodeStats } from './csv-archive.format';
import type { EncodeStats } from './csv-archive.format';
import { ARCHIVE_TABLES, CHILD_TABLES, CSV_ARCHIVE_FORMAT_VERSION, CSV_ARCHIVE_TYPE, EXCLUDED_REFERENCES, ORDERS, REFERENCE_SPECS } from './csv-archive.tables';
import type { RefKind, TableDef } from './csv-archive.tables';
import { ZipFileWriter } from './csv-archive.zip';
import { CsvArchiveStorage } from './csv-archive.storage';
import { IntegrityError, generated, notAvailable, sha256Buffer, sha256File } from '../../common/integrity/archive-integrity';
import type { IntegrityMeta } from '../../common/integrity/archive-integrity';

export interface ArchiveSelection {
  mode: 'SELECTED' | 'FILTER';
  /** SELECTED: the chosen order ids */
  orderIds?: string[];
  /** FILTER: UTC calendar days, YYYY-MM-DD, both inclusive; at least one is required */
  createdFrom?: string;
  createdTo?: string;
  /** FILTER: an existing order status */
  status?: string;
}
export interface Cursor { createdAt: Date; id: string }
export interface SelectionSummary {
  eligibleOrders: number;
  excluded: { offloaded: number; softDeleted: number };
  offloadedSample: string[];
  deletedSample: string[];
  /** SELECTED: ids that do not exist */
  missingSelectedIds: string[];
  /** estimated rows per related entity (orders that exist now; the manifest holds the real counts) */
  expectedCounts: Record<string, number>;
}
export interface ChunkRows { orders: any[]; children: Record<string, any[]> }
/** Read-only queries. A reader only exists inside a snapshot: every call on one reader sees the same database state. */
export interface SnapshotReader {
  summarize(sel: ArchiveSelection): Promise<SelectionSummary>;
  /** The next `size` eligible orders after `after` (createdAt asc, id asc) with ALL their related rows. */
  readChunk(sel: ArchiveSelection, after: Cursor | null, size: number): Promise<ChunkRows>;
  readRefs(kind: RefKind, ids: string[]): Promise<any[]>;
}
export interface CsvArchiveStore {
  /** What the snapshot is, in words, for the manifest (e.g. the database isolation level). Must only describe what is really done. */
  readonly snapshotDescription: string;
  /**
   * Runs `fn` against one consistent snapshot and returns its result. Must throw (never silently continue) when the snapshot
   * cannot be kept for the whole call, e.g. a transaction timeout or a lost connection; `fn`'s own errors pass through unchanged.
   */
  withSnapshot<T>(fn: (reader: SnapshotReader) => Promise<T>): Promise<T>;
}

export interface EngineConfig { maxOrders: number; chunkSize: number; maxFileBytes: number; minFreeBytes: number }
export const DEFAULT_ENGINE_CONFIG: EngineConfig = { maxOrders: 20000, chunkSize: 500, maxFileBytes: 1536 * 1024 * 1024, minFreeBytes: 256 * 1024 * 1024 };

export interface Issue { code: string; message: string; count?: number; sample?: string[] }
export class CsvArchiveError extends Error {
  readonly kind: 'BAD_REQUEST' | 'INCONSISTENT' | 'TOO_LARGE' | 'CHANGED' | 'FAILED';
  readonly issues: Issue[];
  constructor(kind: 'BAD_REQUEST' | 'INCONSISTENT' | 'TOO_LARGE' | 'CHANGED' | 'FAILED', message: string, issues: Issue[] = []) { super(message); this.kind = kind; this.issues = issues; }
}

const SAMPLE = 20;
const REF_BATCH = 1000;

// ------------------------------------------------------------------------------------------------ planning
export interface Plan { summary: SelectionSummary; blockers: Issue[]; exclusions: Issue[] }

/** What the selection would export, and what stops it. Used by the preview and re-run before every generation. */
export async function planSelection(store: SnapshotReader, sel: ArchiveSelection, cfg: EngineConfig = DEFAULT_ENGINE_CONFIG): Promise<Plan> {
  const summary = await store.summarize(sel);
  const blockers: Issue[] = [];
  const exclusions: Issue[] = [];
  if (sel.mode === 'SELECTED') {
    if (summary.missingSelectedIds.length) blockers.push({ code: 'SELECTED_ORDER_NOT_FOUND', message: 'Some selected orders do not exist.', count: summary.missingSelectedIds.length, sample: summary.missingSelectedIds.slice(0, SAMPLE) });
    if (summary.excluded.offloaded) blockers.push({ code: 'SELECTED_ORDER_OFFLOADED', message: 'Some selected orders were offloaded by Phase 07: their items and payments are no longer in the database (they are in the Phase 07 package), so a complete CSV cannot be made for them. Deselect them.', count: summary.excluded.offloaded, sample: summary.offloadedSample });
    if (summary.excluded.softDeleted) blockers.push({ code: 'SELECTED_ORDER_DELETED', message: 'Some selected orders are deleted. Deselect them.', count: summary.excluded.softDeleted, sample: summary.deletedSample });
  } else {
    if (summary.excluded.offloaded) exclusions.push({ code: 'OFFLOADED_ORDERS_EXCLUDED', message: 'Orders offloaded by Phase 07 match the filter but are not in this archive: their items and payments are no longer in the database (they are in the Phase 07 package).', count: summary.excluded.offloaded, sample: summary.offloadedSample });
    if (summary.excluded.softDeleted) exclusions.push({ code: 'DELETED_ORDERS_EXCLUDED', message: 'Deleted orders that match the filter are not included.', count: summary.excluded.softDeleted, sample: summary.deletedSample });
  }
  if (summary.eligibleOrders === 0 && blockers.length === 0) blockers.push({ code: 'NOTHING_TO_EXPORT', message: 'No order matches the selection.' });
  if (summary.eligibleOrders > cfg.maxOrders) blockers.push({ code: 'TOO_MANY_ORDERS', message: `The selection has ${summary.eligibleOrders} orders; one archive holds at most ${cfg.maxOrders}. Narrow the date range.`, count: summary.eligibleOrders });
  return { summary, blockers, exclusions };
}

// ------------------------------------------------------------------------------------------------ CSV file sink
class CsvSink {
  rows = 0;
  bytes = 0;
  private fh: fs.FileHandle | null = null;
  private buf: string[] = [];
  private size = 0;
  readonly def: TableDef;
  readonly path: string;
  private readonly stats: EncodeStats;
  private readonly maxBytes: number;
  constructor(def: TableDef, path: string, stats: EncodeStats, maxBytes: number) { this.def = def; this.path = path; this.stats = stats; this.maxBytes = maxBytes; }
  async open(): Promise<void> { this.fh = await fs.open(this.path, 'wx', 0o600); await this.raw(encodeHeader(this.def.columns)); }
  private async raw(s: string): Promise<void> {
    const b = Buffer.from(s, 'utf8');
    this.bytes += b.length;
    if (this.bytes > this.maxBytes) throw new CsvArchiveError('TOO_LARGE', `${this.def.file} would exceed the per-file limit; narrow the selection.`);
    await this.fh!.write(b);
  }
  async row(rec: Record<string, unknown>): Promise<void> {
    const line = encodeRow(this.def.columns, rec, this.stats);
    this.buf.push(line); this.size += line.length; this.rows++;
    if (this.size >= 64 * 1024) await this.flush();
  }
  async flush(): Promise<void> { if (this.buf.length) { const s = this.buf.join(''); this.buf = []; this.size = 0; await this.raw(s); } }
  async close(): Promise<void> { await this.flush(); if (this.fh) { await this.fh.sync(); await this.fh.close(); this.fh = null; } }
  async abort(): Promise<void> { if (this.fh) { await this.fh.close().catch(() => undefined); this.fh = null; } }
}

// ------------------------------------------------------------------------------------------------ manifest
export interface ManifestInput {
  code: string; createdAt: Date; actorId: string | null; source: { environment: string | null; database: string | null };
  selection: ArchiveSelection; selectedCount: number | null; dateRange: { from: string | null; to: string | null };
  files: { def: TableDef; rows: number; bytes: number; sha256?: string }[]; readme?: { bytes: number; sha256: string }; builtAt?: Date; exclusions: Issue[]; warnings: Issue[]; stats: EncodeStats;
  snapshot: { description: string; startedAt: Date; finishedAt: Date };
}

/** Digest over the sorted `<sha256>  <name>` lines (the `sha256sum -c` format) of the constituent files. Not a checksum of the ZIP. */
export function filesDigest(files: { name: string; sha256: string }[]): string {
  return sha256Buffer([...files].sort((a, b) => (a.name < b.name ? -1 : 1)).map((f) => `${f.sha256}  ${f.name}\n`).join(''));
}

export function manifestIntegrity(i: ManifestInput): IntegrityMeta {
  const all = i.files.map((f) => ({ name: f.def.file, sha256: f.sha256, bytes: f.bytes }));
  if (!i.readme || all.some((f) => !f.sha256)) return notAvailable('Checksums of the package files were not generated for this manifest.');
  const list = [...all.map((f) => ({ name: f.name, sha256: f.sha256 as string })), { name: 'README.txt', sha256: i.readme.sha256 }];
  const meta = generated({ value: filesDigest(list), bytes: all.reduce((n, f) => n + f.bytes, 0) + i.readme.bytes, at: i.builtAt ?? i.createdAt, scope: 'constituent files: SHA-256 of the sorted "<sha256>  <name>" list of every CSV file and README.txt (see files[].sha256 / otherFiles). The checksum of the final ZIP and of manifest.json is stored outside the ZIP in <code>.integrity.json.' });
  meta.note = 'SHA-256 checksums of the files in this package were generated. Nothing has been verified yet (Phase 09CB), and a checksum does not prove the data is restorable or complete.';
  return meta;
}

export function buildManifest(i: ManifestInput) {
  const sel = i.selection;
  return {
    archiveType: CSV_ARCHIVE_TYPE,
    formatVersion: CSV_ARCHIVE_FORMAT_VERSION,
    archiveCode: i.code,
    createdAt: i.createdAt.toISOString(),
    createdBy: i.actorId ? { userId: i.actorId } : null,
    generator: { app: 'bikubuy-backend', phase: '09A', integrityPhase: '09CA' },
    source: { environment: i.source.environment, database: i.source.database },
    selection: {
      mode: sel.mode,
      ...(sel.mode === 'SELECTED' ? { selectedOrders: i.selectedCount, orderIds: sel.orderIds && sel.orderIds.length <= 1000 ? [...sel.orderIds].sort() : undefined } : {
        createdFrom: sel.createdFrom ?? null, createdTo: sel.createdTo ?? null, status: sel.status ?? null,
        dateBasis: 'order createdAt, UTC calendar days, both ends inclusive',
      }),
      alwaysExcluded: 'deleted orders and orders offloaded by Phase 07',
    },
    exportedOrderDateRange: i.dateRange,
    snapshot: {
      consistent: true,
      scope: 'every CSV file in this package (orders, related rows and reference files) was read from the same single database snapshot',
      mechanism: i.snapshot.description,
      readStartedAt: i.snapshot.startedAt.toISOString(),
      readFinishedAt: i.snapshot.finishedAt.toISOString(),
      note: 'Changes made to orders after the snapshot was taken are not in the package. The generator fails instead of producing a package that mixes snapshots.',
    },
    references: {
      included: REFERENCE_SPECS.map(({ def }) => {
        const f = i.files.find((x) => x.def.entity === def.entity);
        return { file: def.file, table: def.table, records: f ? f.rows : 0, referencedBy: def.referencedBy ?? [], columns: def.columns.map((c) => c.name), scope: 'only the rows referenced by exported records; original ids kept' };
      }),
      excluded: EXCLUDED_REFERENCES,
    },
    csvDialect: {
      encoding: 'UTF-8 with BOM', lineEnding: 'CRLF', delimiter: ',', quote: '"',
      nullEncoding: 'NULL is an unquoted empty cell; the empty string is a quoted empty cell ("")',
      dates: 'ISO 8601 UTC with milliseconds', money: 'exact decimal text with the column scale', json: 'canonical JSON text (sorted keys)', booleans: 'true / false',
      formulaProtection: "a text cell starting with = + - @ TAB or CR (after any leading apostrophes) has one apostrophe prepended; undo by removing one leading apostrophe when the cell matches /^'+[=+\\-@\\t\\r]/",
    },
    files: i.files.map(({ def, rows, bytes, sha256 }) => ({
      name: def.file, entity: def.entity, model: def.model, table: def.table, records: rows, bytes, sha256: sha256 ?? null,
      columns: def.columns.map((c) => c.name), primaryKey: def.primaryKey, foreignKeys: def.foreignKeys,
      completeness: def.partial ? 'reference subset: identifying columns of the referenced rows only' : 'every scalar column of the model except those listed under omittedColumns',
      omittedColumns: def.omitted,
    })),
    totals: Object.fromEntries(i.files.map(({ def, rows }) => [def.entity, rows])),
    exclusions: i.exclusions,
    warnings: i.warnings,
    encodingNotes: { formulaEscapedCells: i.stats.formulaEscapedCells, lossyUnicodeCells: i.stats.lossyUnicodeCells },
    otherFiles: i.readme ? [{ name: 'README.txt', bytes: i.readme.bytes, sha256: i.readme.sha256 }] : [],
    // 09CA: checksums of the CONSTITUENT files. manifest.json cannot contain its own checksum or the ZIP's (that would be circular):
    // the SHA-256 of the final ZIP and of this manifest are stored OUTSIDE the ZIP, in <code>.integrity.json next to it.
    integrity: manifestIntegrity(i),
  };
}

export const archiveReadme = (code: string): string => [
  `CartStacks Scale order CSV archive ${code}`,
  '',
  'manifest.json  describes every file: records, columns, keys, filters, warnings and exclusions.',
  'csv/*.csv      one file per entity. Header names are the database field names. Primary and foreign keys are the original ids.',
  '',
  'Consistency: all files were read from ONE database snapshot (see "snapshot" in manifest.json). If that was not possible the archive is not created.',
  '',
  'Reference files (csv/ref_*.csv) hold ONLY the records that exported rows point at, with their original ids:',
  ...REFERENCE_SPECS.map(({ def }) => `  ${def.file.replace('csv/', '').padEnd(28)} ${def.table}  <- ${(def.referencedBy ?? []).join(', ')}`),
  '',
  'Not exported (see "references.excluded" in manifest.json):',
  ...EXCLUDED_REFERENCES.map((e) => `  ${e.table}: ${e.referencedBy.join(', ')} keep their ids only. ${e.reason}`),
  'Unreferenced catalogue data (other products, stores, coupons, zones, campaigns, stock levels) is not part of this archive.',
  '',
  'Format: UTF-8 with BOM, CRLF, RFC 4180 quoting. An unquoted empty cell is NULL; a quoted empty cell ("") is an empty string.',
  "Cells that would start a spreadsheet formula (= + - @ TAB CR) carry one leading apostrophe; remove it to restore the original text.",
  '',
  'This archive was generated by Phase 09A with SHA-256 checksums (Phase 09CA) in manifest.json. It has NOT been verified: verification is a later phase and a checksum does not prove the data is restorable.',
  '',
].join('\n');

// ------------------------------------------------------------------------------------------------ generation
export interface EngineDeps {
  store: CsvArchiveStore;
  storage: CsvArchiveStorage;
  now: () => Date;
  cfg?: EngineConfig;
  source: { environment: string | null; database: string | null };
  onProgress?: (p: { phase: 'preparing' | 'orders' | 'references' | 'packaging' | 'done'; processedOrders: number; totalOrders: number }) => void;
  /** 09CA test seam: the streaming SHA-256 of a file (default: the real one) */
  hashFile?: typeof sha256File;
}
export interface ArchiveResult { code: string; key: string; bytes: number; manifest: ReturnType<typeof buildManifest>; /** archive-level integrity (SHA-256 of the final ZIP); NOT_AVAILABLE when it could not be stored */ integrity: IntegrityMeta; integrityWarning?: string }

const sampleOf = (a: string[]) => a.slice(0, SAMPLE);

export async function generateArchive(deps: EngineDeps, input: { selection: ArchiveSelection; actorId: string | null; expectedOrders?: number }): Promise<ArchiveResult> {
  const cfg = deps.cfg ?? DEFAULT_ENGINE_CONFIG;
  const { store, storage } = deps;
  const sel = input.selection;

  await storage.ensureWritable();
  const free = await storage.freeBytes();
  if (free !== null && free < cfg.minFreeBytes) throw new CsvArchiveError('FAILED', 'The archive storage has too little free space.');
  const at = deps.now();
  let code = storage.newCode(at);
  for (let i = 0; i < 5 && (await storage.exists(code)); i++) code = storage.newCode(at);
  if (await storage.exists(code)) throw new CsvArchiveError('FAILED', 'Could not choose a unique archive name; try again.');

  const release = await storage.acquireLock(code, at); // throws StorageError LOCKED when another generation runs
  const work = storage.workDir(code);
  const stats = newEncodeStats();
  const sinks = new Map<string, CsvSink>();
  try {
    await storage.sweepStaleWork(at);
    await fs.mkdir(work, { recursive: true, mode: 0o700 });

    // ---- ONE snapshot for everything that is written to a CSV file. Only reading and writing local files happens inside it; the
    // ZIP is built afterwards so the database transaction stays as short as the reading itself.
    const snapStart = deps.now();
    const read = await store.withSnapshot(async (reader) => {
      const plan = await planSelection(reader, sel, cfg);
      if (plan.blockers.length) {
        const tooBig = plan.blockers.some((b) => b.code === 'TOO_MANY_ORDERS');
        throw new CsvArchiveError(tooBig ? 'TOO_LARGE' : plan.blockers.some((b) => b.code === 'NOTHING_TO_EXPORT') ? 'BAD_REQUEST' : 'INCONSISTENT', plan.blockers[0].message, plan.blockers);
      }
      if (input.expectedOrders !== undefined && input.expectedOrders !== plan.summary.eligibleOrders) {
        throw new CsvArchiveError('CHANGED', `The selection now has ${plan.summary.eligibleOrders} orders instead of the ${input.expectedOrders} you confirmed. Review the preview again.`);
      }
      const total = plan.summary.eligibleOrders;
      deps.onProgress?.({ phase: 'preparing', processedOrders: 0, totalOrders: total });
      for (const def of ARCHIVE_TABLES) {
        const sink = new CsvSink(def, join(work, def.file.replace('csv/', '')), stats, cfg.maxFileBytes);
        await sink.open();
        sinks.set(def.entity, sink);
      }

      const refIds = new Map<RefKind, Set<string>>(REFERENCE_SPECS.map((r) => [r.kind, new Set<string>()]));
      const note = (kind: RefKind, id: unknown) => { if (typeof id === 'string' && id) refIds.get(kind)!.add(id); };
      const noItems: string[] = []; let noItemsCount = 0;
      let processed = 0; let cursor: Cursor | null = null; let first: Date | null = null; let last: Date | null = null;
      const seenOrders = new Set<string>(); // ids only; bounded by maxOrders

      for (;;) {
        const chunk = await reader.readChunk(sel, cursor, cfg.chunkSize);
        if (chunk.orders.length === 0) break;
        const rank = new Map<string, number>();
        chunk.orders.forEach((o, i) => rank.set(o.id, i));
        for (const o of chunk.orders) {
          if (seenOrders.has(o.id)) throw new CsvArchiveError('INCONSISTENT', 'The same order was read twice; the archive was not created.');
          seenOrders.add(o.id);
          note('platforms', o.platformId); note('stores', o.storeId); note('coupons', o.couponId); note('delivery_zones', o.deliveryZoneId);
          await sinks.get(ORDERS.entity)!.row(o);
        }
        for (const { def, orderColumn } of CHILD_TABLES) {
          const rows = [...(chunk.children[def.entity] ?? [])];
          for (const r of rows) {
            if (!rank.has(r[orderColumn])) throw new CsvArchiveError('INCONSISTENT', `${def.file} contains a row that does not belong to a selected order; the archive was not created.`, [{ code: 'UNRELATED_ROW', message: `${def.entity} row ${String(r.id)}` }]);
          }
          rows.sort((a, b) => (rank.get(a[orderColumn])! - rank.get(b[orderColumn])!) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          const sink = sinks.get(def.entity)!;
          for (const r of rows) await sink.row(r);
        }
        const withItems = new Set<string>();
        for (const it of chunk.children.order_items ?? []) {
          withItems.add(it.orderId);
          note('products', it.productId); note('variations', it.productVariationId); note('campaigns', it.campaignId);
        }
        for (const l of chunk.children.stock_ledger ?? []) note('inventory', l.inventoryId);
        for (const o of chunk.orders) if (!withItems.has(o.id)) { noItemsCount++; if (noItems.length < SAMPLE) noItems.push(o.id); }
        processed += chunk.orders.length;
        const lastOrder = chunk.orders[chunk.orders.length - 1];
        const lastAt = lastOrder.createdAt instanceof Date ? lastOrder.createdAt : new Date(lastOrder.createdAt);
        first ??= chunk.orders[0].createdAt instanceof Date ? chunk.orders[0].createdAt : new Date(chunk.orders[0].createdAt);
        last = lastAt;
        cursor = { createdAt: lastAt, id: lastOrder.id };
        if (processed > cfg.maxOrders) throw new CsvArchiveError('TOO_LARGE', `More than ${cfg.maxOrders} orders matched while generating; the archive was not created. Narrow the selection.`);
        deps.onProgress?.({ phase: 'orders', processedOrders: processed, totalOrders: total });
        if (chunk.orders.length < cfg.chunkSize) break;
      }
      // Inside one snapshot the count read at the start must equal what was exported. A difference means the snapshot did not hold:
      // fail rather than hand out a package that cannot be trusted.
      if (processed !== total) throw new CsvArchiveError('INCONSISTENT', `The snapshot counted ${total} orders but ${processed} were read; the archive was not created.`);

      // reference files: ONLY the rows the exported records point at; a missing target is an inconsistency, never skipped
      deps.onProgress?.({ phase: 'references', processedOrders: processed, totalOrders: total });
      const missing: Issue[] = [];
      for (const { kind, def, label } of REFERENCE_SPECS) {
        const sorted = [...refIds.get(kind)!].sort();
        const found = new Set<string>();
        const sink = sinks.get(def.entity)!;
        for (let i = 0; i < sorted.length; i += REF_BATCH) {
          const rows = await reader.readRefs(kind, sorted.slice(i, i + REF_BATCH));
          rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          for (const r of rows) {
            found.add(r.id); await sink.row(r);
            // follow the chain so every foreign key inside the package resolves inside the package
            if (kind === 'inventory') note('variations', r.productVariationId);
            if (kind === 'variations') note('products', r.productId);
          }
        }
        const gone = sorted.filter((id) => !found.has(id));
        if (gone.length) missing.push({ code: 'REFERENCE_MISSING', message: `Exported records point at ${gone.length} ${label} record(s) that do not exist in the snapshot.`, count: gone.length, sample: sampleOf(gone) });
      }
      if (missing.length) throw new CsvArchiveError('INCONSISTENT', 'Some records referenced by the exported rows are missing; the archive was not created.', missing);
      for (const s of sinks.values()) await s.close();
      return { plan, total, processed, noItems, noItemsCount, first, last };
    });
    const snapEnd = deps.now();
    const { plan, total, processed, noItems, noItemsCount, first, last } = read;

    // 09CA: SHA-256 of every constituent file, streamed from disk. Any failure aborts BEFORE anything is published.
    const hashes = new Map<string, string>();
    try {
      for (const def of ARCHIVE_TABLES) {
        const sink = sinks.get(def.entity)!;
        const h = await (deps.hashFile ?? sha256File)(sink.path);
        if (h.bytes !== sink.bytes) throw new IntegrityError('SIZE_CHANGED', 'size mismatch');
        hashes.set(def.entity, h.sha256);
      }
    } catch (e) { throw new CsvArchiveError('FAILED', `The archive files could not be checksummed (${e instanceof IntegrityError ? e.kind : 'error'}); the archive was not created.`); }
    const readmeText = archiveReadme(code);
    const readme = { bytes: Buffer.byteLength(readmeText), sha256: sha256Buffer(readmeText) };

    const orderRows = sinks.get(ORDERS.entity)!.rows;
    if (orderRows !== processed) throw new CsvArchiveError('FAILED', 'Internal count mismatch while writing orders; the archive was not created.');
    const warnings: Issue[] = [];
    if (noItemsCount) warnings.push({ code: 'ORDER_WITHOUT_ITEMS', message: 'Some exported orders have no order items in the database.', count: noItemsCount, sample: noItems });
    if (stats.lossyUnicodeCells) warnings.push({ code: 'LOSSY_UNICODE', message: 'Some text contained unpaired UTF-16 surrogates that cannot be stored in UTF-8; they were written as U+FFFD.', count: stats.lossyUnicodeCells });

    const manifest = buildManifest({
      code, createdAt: at, actorId: input.actorId, source: deps.source, selection: sel,
      selectedCount: sel.mode === 'SELECTED' ? processed : null,
      dateRange: { from: first ? first.toISOString() : null, to: last ? (last as Date).toISOString() : null },
      files: ARCHIVE_TABLES.map((def) => ({ def, rows: sinks.get(def.entity)!.rows, bytes: sinks.get(def.entity)!.bytes, sha256: hashes.get(def.entity) })), readme, builtAt: deps.now(),
      exclusions: [
        ...plan.exclusions,
        ...EXCLUDED_REFERENCES.map((e) => ({ code: 'REFERENCE_NOT_EXPORTED', message: `${e.table} (${e.referencedBy.join(', ')}): ${e.reason}` })),
        { code: 'UNREFERENCED_DATA_NOT_EXPORTED', message: 'Records that no exported row points at (the rest of the catalogue, other stores, coupons, delivery zones, campaigns, live stock levels) are not part of this archive.' },
        ...ARCHIVE_TABLES.flatMap((d) => d.omitted.map((o) => ({ code: 'COLUMN_OMITTED', message: `${d.file}: ${o.column} is not exported: ${o.reason}` }))),
      ],
      warnings, stats, snapshot: { description: store.snapshotDescription, startedAt: snapStart, finishedAt: snapEnd },
    });

    deps.onProgress?.({ phase: 'packaging', processedOrders: processed, totalOrders: total });
    const tmpZip = join(work, 'archive.zip.part');
    const zip = new ZipFileWriter(tmpZip, at);
    await zip.open();
    const manifestText = JSON.stringify(manifest, null, 2) + '\n';
    try {
      await zip.addBuffer('manifest.json', manifestText);
      await zip.addBuffer('README.txt', readmeText);
      for (const def of ARCHIVE_TABLES) await zip.addFile(def.file, sinks.get(def.entity)!.path);
      await zip.finish();
    } catch (e) { await zip.abort(); throw e; }
    // 09CA: checksum of the finished ZIP, taken from the file that is about to be hard-linked (same bytes as the final archive).
    let zipHash: { sha256: string; bytes: number };
    try { zipHash = await (deps.hashFile ?? sha256File)(tmpZip); } catch (e) { throw new CsvArchiveError('FAILED', `The finished archive could not be checksummed (${e instanceof IntegrityError ? e.kind : 'error'}); it was not stored.`); }
    const stored = await storage.commit(code, tmpZip);
    // The ZIP is published (atomic, no overwrite). From here on a problem with the checksum record must NOT remove or hide the archive.
    let integrity: IntegrityMeta; let integrityWarning: string | undefined;
    try {
      if (stored.bytes !== zipHash.bytes) throw new IntegrityError('SIZE_CHANGED', 'stored size differs from the checksummed size');
      integrity = generated({ value: zipHash.sha256, bytes: zipHash.bytes, at: deps.now(), scope: 'the final archive file (the ZIP exactly as stored and downloaded)' });
      await storage.writeIntegrity(code, { contractVersion: integrity.contractVersion, archiveCode: code, file: `${code}.zip`, manifestSha256: sha256Buffer(manifestText), integrity });
    } catch (e: any) {
      integrity = notAvailable('The checksum of this archive could not be stored.');
      integrityWarning = `The archive was stored, but its checksum record could not be written (${e instanceof IntegrityError ? e.kind : e?.code ?? 'error'}). The archive is intact; it is reported without a checksum.`;
    }
    deps.onProgress?.({ phase: 'done', processedOrders: processed, totalOrders: total });
    return { code, key: stored.key, bytes: stored.bytes, manifest, integrity, integrityWarning };
  } catch (e) {
    for (const s of sinks.values()) await s.abort();
    throw e;
  } finally {
    await storage.cleanup(code);
    await release();
  }
}
