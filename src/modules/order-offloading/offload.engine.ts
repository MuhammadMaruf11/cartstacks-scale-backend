// Order-offloading engine (PHASE 11EH): the orchestration of export -> verify -> remove, and of restore.
// All database access goes through the OffloadStore / OffloadTx ports and all file access through OffloadStorage, so the
// ordering and safety rules below are tested without a database (offload.engine.test.mjs).
//
// THE SAFETY ORDER (offload):
//   1. choose orders, apply the eligibility rules (active / unsettled / too recent orders are skipped, never packaged);
//   2. read everything about them, build the package in memory;
//   3. write it to storage, read it back, and fully VERIFY the stored bytes (checksums, relations, counts, digests);
//   4. only now remove source data - per order, in its own transaction, which re-locks the row, re-checks eligibility and
//      compares the live data to the packaged digest. Any difference leaves that order untouched and reports why.
//   If steps 2-3 fail, NOTHING in the database has been written except the index row, which is marked FAILED.
//
// WHAT "REMOVE" MEANS: the order's line items and structured address snapshot are removed. The order header row (number,
// identity, platform, status, money totals, customer snapshot), its payments, invoice, history and every reference from
// other tables stay, because accounting reports, the payment ledger, coupons, reviews and legal records depend on them.
// The header is flagged (offloadedAt / offloadPackageId) so every operational screen hides it.
import { randomUUID } from 'node:crypto';
import { buildPackage, readPackageBundles, verifyPackage, type OrderBundle, type PackageManifest, type VerifyReport } from './offload.package';
import { planRestore, type RestoreLookups, type RestorePlan } from './offload.restore-plan';
import { OffloadStorageError, storageKeyFor, type OffloadStorage } from './offload.storage';
import {
  MANUAL_MIN_AGE_DAYS,
  MAX_PACKAGE_ORDERS,
  ageCutoff,
  coreDigest,
  derivePackageStatus,
  evaluateEligibility,
  isRestorableStatus,
  makePackageCode,
  normalizeSettings,
  type EligibilityFacts,
  type EntryStatus,
  type OffloadSettings,
  type PackageStatus,
  type Rec,
} from './offload.util';

// ------------------------------------------------------------------------------------------------------------ ports
export interface OrderFacts extends EligibilityFacts {
  id: string;
  orderNumber: string;
  offloadPackageId: string | null;
  itemCount: number;
}
export interface PackageRecord {
  id: string;
  code: string;
  status: PackageStatus;
  trigger: 'MANUAL' | 'AUTO';
  storageKey: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  orderCount: number;
  itemCount: number;
  paymentCount: number;
  eventCount: number;
  dateFrom: string | null;
  dateTo: string | null;
  createdById: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  verifiedAt: Date | null;
  offloadedAt: Date | null;
  error: string | null;
}
export interface EntryRecord {
  packageId: string;
  orderId: string;
  orderNumber: string;
  status: EntryStatus;
  coreSha256: string;
  itemCount: number;
  total: string;
  orderStatus: string;
  platformKey: string | null;
  orderCreatedAt: string;
  offloadedAt: Date | null;
  restoredAt: Date | null;
  restoredById: string | null;
  note: string | null;
}
export interface RunRecord {
  kind: 'EXPORT' | 'OFFLOAD' | 'RESTORE' | 'AUTO';
  trigger: 'MANUAL' | 'AUTO';
  actorId: string | null;
  packageId: string | null;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED' | 'NOOP';
  requested: number;
  succeeded: number;
  skipped: number;
  failed: number;
  result: unknown;
  startedAt: Date;
}
export interface OffloadTx {
  lockOrder(orderId: string): Promise<OrderFacts | null>;
  loadCore(orderId: string): Promise<{ order: Rec; items: Rec[]; payments: Rec[]; invoice: Rec | null }>;
  trim(orderId: string, ctx: { packageId: string; packageCode: string; actorId: string | null; now: Date }): Promise<void>;
  getEntry(packageId: string, orderId: string): Promise<EntryRecord | null>;
  patchEntry(packageId: string, orderId: string, patch: Partial<Pick<EntryRecord, 'status' | 'offloadedAt' | 'restoredAt' | 'restoredById' | 'note'>>): Promise<void>;
  restoreLookups(bundle: OrderBundle, orderRowExists: boolean): Promise<RestoreLookups>;
  applyRestore(bundle: OrderBundle, plan: RestorePlan, ctx: { packageId: string; packageCode: string; actorId: string | null; now: Date }): Promise<void>;
}
export interface OffloadStore {
  loadFacts(orderIds: string[]): Promise<Map<string, OrderFacts>>;
  loadBundles(orderIds: string[]): Promise<OrderBundle[]>;
  findAutoCandidates(cutoff: Date, limit: number): Promise<string[]>;
  createPackage(rec: PackageRecord): Promise<void>;
  updatePackage(id: string, patch: Partial<PackageRecord>): Promise<void>;
  getPackage(id: string): Promise<PackageRecord | null>;
  createEntries(rows: EntryRecord[]): Promise<void>;
  listEntries(packageId: string): Promise<EntryRecord[]>;
  patchEntry(packageId: string, orderId: string, patch: Partial<Pick<EntryRecord, 'status' | 'note'>>): Promise<void>;
  transaction<T>(fn: (tx: OffloadTx) => Promise<T>): Promise<T>;
  recordRun(run: RunRecord): Promise<void>;
  /** PHASE 07C: marks BUILDING packages older than the cutoff (and not in excludeIds) as FAILED; returns them. Touches no order data. */
  failStaleBuilding(olderThan: Date, excludeIds?: string[]): Promise<{ id: string; storageKey: string | null }[]>;
  /** FAILED packages that still point at an archive file (most recent first). */
  listFailedWithKeys(limit: number): Promise<{ id: string; storageKey: string }[]>;
  /** true when ANOTHER non-failed package uses this storage key (its file must then never be deleted) */
  keyUsedByOther(storageKey: string, exceptId: string): Promise<boolean>;
}
export interface EngineDeps {
  store: OffloadStore;
  storage: OffloadStorage;
  /** PHASE 07B: optional second copy of every package. When set, NO order data is removed unless BOTH copies are verified. */
  secondary?: OffloadStorage | null;
  /** PHASE 07C: a new package is refused (nothing written anywhere) unless every location has size + this much free space. Default 50 MB. */
  minFreeBytes?: number;
  now?: () => Date;
  newId?: () => string;
  log?: { warn(m: string): void; error(m: string): void };
}

// ------------------------------------------------------------------------------------------------------------ results
export interface OrderOutcome {
  orderId: string;
  orderNumber: string | null;
  outcome: 'EXPORTED' | 'OFFLOADED' | 'RESTORED' | 'SKIPPED' | 'FAILED';
  code?: string;
  message?: string;
  warnings?: string[];
}
export interface CreateResult {
  packageId: string | null;
  packageCode: string | null;
  status: PackageStatus | 'NONE';
  /** true when a package file was created, stored and verified */
  packaged: boolean;
  /** true when the failure happened before any source data was touched (always the case for a FAILED package) */
  sourceUntouched: boolean;
  error?: string;
  orders: OrderOutcome[];
  counts: { requested: number; packaged: number; offloaded: number; skipped: number; failed: number };
}
export interface RestoreResult {
  packageId: string;
  status: PackageStatus;
  /** set when the package failed verification: nothing was restored or changed */
  aborted?: { reason: string; verify: VerifyReport };
  /** which verified copy the data was read from (SECONDARY only when the primary failed verification) */
  source?: 'PRIMARY' | 'SECONDARY';
  orders: OrderOutcome[];
  counts: { requested: number; restored: number; skipped: number; failed: number };
}
export class OffloadError extends Error {
  readonly kind: 'NOT_FOUND' | 'CONFLICT' | 'INVALID' | 'UNAVAILABLE';
  constructor(message: string, kind: 'NOT_FOUND' | 'CONFLICT' | 'INVALID' | 'UNAVAILABLE') {
    super(message);
    this.name = 'OffloadError';
    this.kind = kind;
  }
}

const SAFE_FAIL = 'The package could not be created or verified. No order data was changed.';
const SAFE_FAIL_SECONDARY = 'The package could not be saved and verified in BOTH storage locations. No order data was changed.';
const SAFE_FAIL_SPACE = 'There is not enough free disk space in one of the archive storage locations. No package was written and no order data was changed.';
class InsufficientSpaceError extends Error {}
const SAFE_FAIL_COPIES = 'The package could not be verified in both storage locations. Nothing was removed.';
const errName = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : 'error');

export class OffloadEngine {
  private readonly store: OffloadStore;
  private readonly storage: OffloadStorage;
  private readonly secondary: OffloadStorage | null;
  private readonly minFreeBytes: number;
  /** packages being built by THIS process right now: never touched by cleanup */
  private readonly activeBuilds = new Set<string>();
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly log: { warn(m: string): void; error(m: string): void };

  constructor(deps: EngineDeps) {
    this.store = deps.store;
    this.storage = deps.storage;
    this.secondary = deps.secondary ?? null;
    this.minFreeBytes = Math.max(0, deps.minFreeBytes ?? 50 * 1024 * 1024);
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
    this.log = deps.log ?? { warn: () => undefined, error: () => undefined };
  }

  // ---------------------------------------------------------------------------------------------------- preview
  /** Read-only: the verdict for each order. */
  async preview(orderIds: string[], minAgeDays: number) {
    const ids = [...new Set(orderIds)].slice(0, MAX_PACKAGE_ORDERS);
    const facts = await this.store.loadFacts(ids);
    const now = this.now();
    return ids.map((id) => {
      const f = facts.get(id);
      if (!f) return { orderId: id, orderNumber: null, eligible: false, reasons: [{ code: 'NOT_FOUND', message: 'Order not found.' }] };
      const v = evaluateEligibility(f, now, minAgeDays);
      return { orderId: id, orderNumber: f.orderNumber, eligible: v.eligible, reasons: v.reasons as { code: string; message: string }[] };
    });
  }

  // ---------------------------------------------------------------------------------------------------- create
  async createPackage(input: { orderIds: string[]; offload: boolean; trigger: 'MANUAL' | 'AUTO'; actorId: string | null; minAgeDays?: number }): Promise<CreateResult> {
    const startedAt = this.now();
    const ids = [...new Set(input.orderIds.filter((x) => typeof x === 'string' && x.length > 0))];
    if (ids.length === 0) throw new OffloadError('Select at least one order.', 'INVALID');
    if (ids.length > MAX_PACKAGE_ORDERS) throw new OffloadError(`A package holds at most ${MAX_PACKAGE_ORDERS} orders; select fewer.`, 'INVALID');
    const minAge = Math.max(MANUAL_MIN_AGE_DAYS, input.minAgeDays ?? MANUAL_MIN_AGE_DAYS);

    const outcomes: OrderOutcome[] = [];
    const facts = await this.store.loadFacts(ids);
    const include: string[] = [];
    for (const id of ids) {
      const f = facts.get(id);
      if (!f) {
        outcomes.push({ orderId: id, orderNumber: null, outcome: 'SKIPPED', code: 'NOT_FOUND', message: 'Order not found.' });
        continue;
      }
      if (f.offloadedAt) {
        outcomes.push({ orderId: id, orderNumber: f.orderNumber, outcome: 'SKIPPED', code: 'ALREADY_OFFLOADED', message: 'Already offloaded; its data is in an earlier package (restore it to export again).' });
        continue;
      }
      if (input.offload) {
        const v = evaluateEligibility(f, this.now(), minAge);
        if (!v.eligible) {
          outcomes.push({ orderId: id, orderNumber: f.orderNumber, outcome: 'SKIPPED', code: v.reasons[0].code, message: v.reasons.map((r) => r.message).join(' ') });
          continue;
        }
      }
      include.push(id);
    }
    const counts = () => ({
      requested: ids.length,
      packaged: outcomes.filter((o) => o.outcome === 'EXPORTED' || o.outcome === 'OFFLOADED').length,
      offloaded: outcomes.filter((o) => o.outcome === 'OFFLOADED').length,
      skipped: outcomes.filter((o) => o.outcome === 'SKIPPED').length,
      failed: outcomes.filter((o) => o.outcome === 'FAILED').length,
    });
    if (include.length === 0) {
      const res: CreateResult = { packageId: null, packageCode: null, status: 'NONE', packaged: false, sourceUntouched: true, orders: outcomes, counts: counts() };
      await this.record('NOOP', input.offload ? 'OFFLOAD' : 'EXPORT', input, null, res, startedAt);
      return res;
    }

    const packageId = this.newId();
    const created = this.now();
    const code = makePackageCode(created, packageId);
    const key = storageKeyFor(code, created);
    let stored = false;
    // 'primary' = failure while writing/verifying the primary copy; 'secondary' = primary is already verified and stays put
    let stage: 'primary' | 'secondary' = 'primary';
    await this.store.createPackage({
      id: packageId, code, status: 'BUILDING', trigger: input.trigger, storageKey: key, sizeBytes: null, sha256: null,
      orderCount: include.length, itemCount: 0, paymentCount: 0, eventCount: 0, dateFrom: null, dateTo: null,
      createdById: input.actorId, createdAt: created, finishedAt: null, verifiedAt: null, offloadedAt: null, error: null,
    });

    this.activeBuilds.add(packageId);
    let manifest: PackageManifest;
    try {
      const bundles = await this.store.loadBundles(include);
      const have = new Set(bundles.map((b) => b.order.id));
      for (const id of include) {
        if (!have.has(id)) throw new Error(`order ${id} disappeared while the package was being built`);
      }
      const built = buildPackage({ packageId, packageCode: code, createdAt: created, trigger: input.trigger, createdById: input.actorId, bundles });
      manifest = built.manifest;
      await this.assertSpace(built.zip.length); // before ANY write: a full disk in either location stops here, nothing is created
      const put = await this.storage.put(key, built.zip);
      stored = true;
      // verify what is really in storage, not what we hold in memory
      const back = await this.storage.get(key);
      const report = verifyPackage(back, { expectedSha256: put.sha256, expectedPackageId: packageId, expectedOrderIds: include });
      if (!report.ok) throw new Error(`verification failed: ${report.errors.slice(0, 3).map((e) => e.code).join(',')}`);
      if (this.secondary) {
        // PHASE 07B: the second copy is written (write-once, atomic, read-back checked by the storage) and then fully verified
        // from what is really stored there. The primary copy is already verified and is NEVER removed from this point on.
        stage = 'secondary';
        const put2 = await this.secondary.put(key, built.zip);
        if (put2.sha256 !== put.sha256 || put2.sizeBytes !== put.sizeBytes) throw new Error('secondary copy does not match the primary copy');
        const back2 = await this.secondary.get(key);
        const report2 = verifyPackage(back2, { expectedSha256: put.sha256, expectedPackageId: packageId, expectedOrderIds: include });
        if (!report2.ok) throw new Error(`secondary verification failed: ${report2.errors.slice(0, 3).map((e) => e.code).join(',')}`);
      }
      await this.store.createEntries(
        manifest.orders.map((e) => ({
          packageId, orderId: e.orderId, orderNumber: e.orderNumber, status: 'PACKAGED' as const, coreSha256: e.coreSha256,
          itemCount: e.counts.items, total: e.total, orderStatus: e.status, platformKey: e.platformKey, orderCreatedAt: e.createdAt,
          offloadedAt: null, restoredAt: null, restoredById: null, note: null,
        })),
      );
      await this.store.updatePackage(packageId, {
        status: 'EXPORTED', sizeBytes: put.sizeBytes, sha256: put.sha256, itemCount: manifest.totals.items, paymentCount: manifest.totals.payments,
        eventCount: manifest.totals.events, dateFrom: manifest.dateRange.from, dateTo: manifest.dateRange.to, finishedAt: this.now(), verifiedAt: this.now(),
      });
    } catch (e) {
      // FAILURE BEFORE ANY SOURCE DATA WAS TOUCHED: remove the half-finished file, mark the index row FAILED, report.
      this.log.error(`offload package ${code} failed before removal (${stage} stage): ${errName(e)}`);
      // The primary file is removed only when the failure was in the primary stage. Once the primary copy is verified, a
      // secondary failure never deletes it (it is the only verified copy and may be needed to retry or investigate).
      if (stored && stage === 'primary') await this.storage.remove(key).catch(() => undefined);
      const failMsg = e instanceof InsufficientSpaceError ? SAFE_FAIL_SPACE : stage === 'secondary' ? SAFE_FAIL_SECONDARY : SAFE_FAIL;
      await this.store.updatePackage(packageId, { status: 'FAILED', error: failMsg, finishedAt: this.now() }).catch(() => undefined);
      for (const id of include) outcomes.push({ orderId: id, orderNumber: facts.get(id)?.orderNumber ?? null, outcome: 'FAILED', code: 'PACKAGE_FAILED', message: failMsg });
      const res: CreateResult = { packageId, packageCode: code, status: 'FAILED', packaged: false, sourceUntouched: true, error: failMsg, orders: outcomes, counts: counts() };
      await this.record('FAILED', input.offload ? 'OFFLOAD' : 'EXPORT', input, packageId, res, startedAt);
      return res;
    } finally {
      this.activeBuilds.delete(packageId);
    }

    for (const id of include) outcomes.push({ orderId: id, orderNumber: facts.get(id)?.orderNumber ?? null, outcome: 'EXPORTED' });
    let status: PackageStatus = 'EXPORTED';
    if (input.offload) {
      const removed = await this.removeSources(packageId, code, manifest, include, input.actorId, minAge, true);
      for (const r of removed) {
        const i = outcomes.findIndex((o) => o.orderId === r.orderId && (o.outcome === 'EXPORTED'));
        if (i >= 0) outcomes[i] = r;
      }
      status = await this.refreshStatus(packageId);
    }
    const res: CreateResult = { packageId, packageCode: code, status, packaged: true, sourceUntouched: !outcomes.some((o) => o.outcome === 'OFFLOADED'), orders: outcomes, counts: counts() };
    const failed = res.counts.failed + res.counts.skipped;
    await this.record(failed === 0 ? 'SUCCESS' : res.counts.offloaded > 0 || !input.offload ? 'PARTIAL' : 'FAILED', input.offload ? 'OFFLOAD' : 'EXPORT', input, packageId, res, startedAt);
    return res;
  }

  // ---------------------------------------------------------------------------------------------------- remove sources
  /** Per order: its own transaction -> lock, re-check eligibility, compare live data to the package, trim. */
  private async removeSources(packageId: string, packageCode: string, manifest: PackageManifest, orderIds: string[], actorId: string | null, minAgeDays: number, copiesVerified: boolean): Promise<OrderOutcome[]> {
    // PHASE 07B hard gate: callers must have verified every required copy (primary, and secondary when configured).
    if (copiesVerified !== true) throw new Error('refusing to remove order data: required archive copies are not verified');
    const out: OrderOutcome[] = [];
    const entries = new Map(manifest.orders.map((e) => [e.orderId, e]));
    for (const id of orderIds) {
      const entry = entries.get(id);
      if (!entry) {
        out.push({ orderId: id, orderNumber: null, outcome: 'FAILED', code: 'NOT_IN_PACKAGE', message: 'The order is not in the package.' });
        continue;
      }
      try {
        const r = await this.store.transaction(async (tx): Promise<OrderOutcome> => {
          const now = this.now();
          const lock = await tx.lockOrder(id);
          const base = { orderId: id, orderNumber: entry.orderNumber };
          if (!lock) return { ...base, outcome: 'SKIPPED', code: 'ORDER_MISSING', message: 'The order no longer exists; nothing to remove.' };
          const ent = await tx.getEntry(packageId, id);
          if (!ent || ent.status !== 'PACKAGED') return { ...base, outcome: 'SKIPPED', code: 'NOT_PACKAGED', message: 'The package entry is not in a state that allows removal.' };
          if (lock.offloadedAt) return { ...base, outcome: 'SKIPPED', code: 'ALREADY_OFFLOADED', message: 'Already offloaded.' };
          const verdict = evaluateEligibility(lock, now, minAgeDays);
          if (!verdict.eligible) return { ...base, outcome: 'SKIPPED', code: verdict.reasons[0].code, message: verdict.reasons.map((x) => x.message).join(' ') };
          const live = await tx.loadCore(id);
          if (coreDigest(live) !== entry.coreSha256) {
            return { ...base, outcome: 'SKIPPED', code: 'CHANGED_SINCE_EXPORT', message: 'The order was changed after the package was created; it was left untouched. Export it again.' };
          }
          await tx.trim(id, { packageId, packageCode, actorId, now });
          await tx.patchEntry(packageId, id, { status: 'OFFLOADED', offloadedAt: now });
          return { ...base, outcome: 'OFFLOADED' };
        });
        out.push(r);
      } catch (e) {
        // the transaction rolled back: this order is exactly as it was
        this.log.error(`offload removal failed for ${entry.orderNumber}: ${errName(e)}`);
        out.push({ orderId: id, orderNumber: entry.orderNumber, outcome: 'FAILED', code: 'REMOVAL_FAILED', message: 'Removal failed and was rolled back; the order is unchanged.' });
      }
    }
    return out;
  }

  /** Offloads the not-yet-removed orders of an existing (exported) package, after re-verifying it. */
  async offloadPackage(packageId: string, actorId: string | null, trigger: 'MANUAL' | 'AUTO' = 'MANUAL', minAgeDays = MANUAL_MIN_AGE_DAYS): Promise<CreateResult> {
    const startedAt = this.now();
    const pkg = await this.mustGet(packageId);
    if (pkg.status === 'FAILED' || pkg.status === 'BUILDING') throw new OffloadError('This package is not usable.', 'CONFLICT');
    const entries = await this.store.listEntries(packageId);
    const todoIds = entries.filter((e) => e.status === 'PACKAGED').map((e) => e.orderId);
    // a package from before a secondary location was configured gets its missing second copy written (never overwritten) first
    if (this.secondary && todoIds.length > 0) await this.ensureSecondaryCopy(pkg, entries);
    const verify = await this.verifyBoth(pkg, entries);
    if (!verify.ok) {
      const res: CreateResult = { packageId, packageCode: pkg.code, status: pkg.status, packaged: false, sourceUntouched: true, error: this.secondary ? SAFE_FAIL_COPIES : 'The stored package failed verification. Nothing was removed.', orders: [], counts: { requested: 0, packaged: 0, offloaded: 0, skipped: 0, failed: 0 } };
      await this.record('FAILED', 'OFFLOAD', { trigger, actorId, orderIds: [] }, packageId, { res, verify }, startedAt);
      return res;
    }
    const todo = entries.filter((e) => e.status === 'PACKAGED').map((e) => e.orderId);
    if (todo.length === 0) throw new OffloadError('Every order in this package has already been processed.', 'CONFLICT');
    const back = await this.storage.get(pkg.storageKey!);
    const { manifest } = readPackageBundles(back);
    const outcomes = await this.removeSources(packageId, pkg.code, manifest, todo, actorId, Math.max(MANUAL_MIN_AGE_DAYS, minAgeDays), true);
    const status = await this.refreshStatus(packageId);
    const res: CreateResult = {
      packageId, packageCode: pkg.code, status, packaged: true, sourceUntouched: !outcomes.some((o) => o.outcome === 'OFFLOADED'), orders: outcomes,
      counts: { requested: todo.length, packaged: todo.length, offloaded: outcomes.filter((o) => o.outcome === 'OFFLOADED').length, skipped: outcomes.filter((o) => o.outcome === 'SKIPPED').length, failed: outcomes.filter((o) => o.outcome === 'FAILED').length },
    };
    await this.record(res.counts.offloaded === todo.length ? 'SUCCESS' : res.counts.offloaded > 0 ? 'PARTIAL' : 'FAILED', 'OFFLOAD', { trigger, actorId, orderIds: todo }, packageId, res, startedAt);
    return res;
  }

  // ---------------------------------------------------------------------------------------------------- verify
  /** Same checks against one specific storage location. */
  private async verifyIn(storage: OffloadStorage, pkg: PackageRecord, entries: EntryRecord[]): Promise<VerifyReport> {
    if (!pkg.storageKey || !pkg.sha256) return { ok: false, errors: [{ code: 'NOT_STORED', message: 'The package has no stored file.' }], warnings: [], manifest: null, orderCount: 0 };
    let buf: Buffer;
    try {
      buf = await storage.get(pkg.storageKey);
    } catch (e) {
      const msg = e instanceof OffloadStorageError ? e.message : 'The package file could not be read.';
      return { ok: false, errors: [{ code: 'STORAGE_READ', message: msg }], warnings: [], manifest: null, orderCount: 0 };
    }
    return verifyPackage(buf, { expectedSha256: pkg.sha256, expectedPackageId: pkg.id, expectedOrderIds: entries.map((e) => e.orderId) });
  }

  /** Every REQUIRED copy must verify: the primary, and the secondary when one is configured. Primary report is returned. */
  private async verifyBoth(pkg: PackageRecord, entries: EntryRecord[]): Promise<VerifyReport & { secondary?: VerifyReport }> {
    const primary = await this.verifyIn(this.storage, pkg, entries);
    if (!this.secondary) return primary;
    const secondary = await this.verifyIn(this.secondary, pkg, entries);
    if (primary.ok && !secondary.ok) {
      return { ...primary, ok: false, errors: [{ code: 'SECONDARY_COPY_INVALID', message: 'The secondary copy is missing or failed verification.' }, ...secondary.errors], secondary };
    }
    return { ...primary, ok: primary.ok && secondary.ok, secondary };
  }

  /** Writes the secondary copy from the VERIFIED primary when (and only when) the secondary has no file under the key. */
  private async ensureSecondaryCopy(pkg: PackageRecord, entries: EntryRecord[]): Promise<void> {
    if (!this.secondary || !pkg.storageKey) return;
    try {
      if (await this.secondary.exists(pkg.storageKey)) return; // never overwrite; an existing copy is judged by verifyBoth
      const primary = await this.verifyIn(this.storage, pkg, entries);
      if (!primary.ok) return;
      await this.secondary.put(pkg.storageKey, await this.storage.get(pkg.storageKey));
    } catch (e) {
      this.log.error(`could not write the secondary copy of ${pkg.code}: ${errName(e)}`); // verifyBoth then fails -> nothing removed
    }
  }

  /** Read-only verification of a stored package (also stamps verifiedAt only when every required copy passes). */
  async verifyPackageById(packageId: string): Promise<VerifyReport & { secondary?: VerifyReport }> {
    const pkg = await this.mustGet(packageId);
    const report = await this.verifyBoth(pkg, await this.store.listEntries(packageId));
    if (report.ok) await this.store.updatePackage(packageId, { verifiedAt: this.now() });
    return report;
  }

  /**
   * The bytes to restore from / download. The primary copy is used when it verifies. Only if it does NOT, and a secondary
   * copy exists AND passes the same full verification, that copy is used - and the result says so (never silent).
   */
  async readVerified(pkg: PackageRecord, entries: EntryRecord[]): Promise<{ ok: true; buf: Buffer; source: 'PRIMARY' | 'SECONDARY' } | { ok: false; report: VerifyReport }> {
    const primary = await this.verifyIn(this.storage, pkg, entries);
    if (primary.ok) return { ok: true, buf: await this.storage.get(pkg.storageKey!), source: 'PRIMARY' };
    if (this.secondary) {
      const second = await this.verifyIn(this.secondary, pkg, entries);
      if (second.ok) {
        this.log.warn(`package ${pkg.code}: primary copy failed verification; using the VERIFIED secondary copy`);
        return { ok: true, buf: await this.secondary.get(pkg.storageKey!), source: 'SECONDARY' };
      }
    }
    return { ok: false, report: primary };
  }

  // ---------------------------------------------------------------------------------------------------- restore
  async restorePackage(input: { packageId: string; orderIds?: string[]; actorId: string | null }): Promise<RestoreResult> {
    const startedAt = this.now();
    const pkg = await this.mustGet(input.packageId);
    if (!isRestorableStatus(pkg.status)) {
      throw new OffloadError(
        pkg.status === 'RESTORED' ? 'Every order of this package has already been restored.' : pkg.status === 'EXPORTED' ? 'No order of this package has been removed from the database, so there is nothing to restore.' : 'This package cannot be restored.',
        'CONFLICT',
      );
    }
    const entries = await this.store.listEntries(input.packageId);
    // PHASE 07C: a FULL restore targets only orders that are currently offloaded. Entries already restored are history, not work.
    // An explicit selection keeps its behaviour (an already-restored order is reported as ALREADY_RESTORED).
    if (!(input.orderIds && input.orderIds.length) && !entries.some((e) => e.status === 'OFFLOADED')) {
      throw new OffloadError('No order of this package is currently offloaded, so there is nothing to restore.', 'CONFLICT');
    }
    const read = await this.readVerified(pkg, entries);
    if (!read.ok) {
      const verify = read.report;
      const res: RestoreResult = {
        packageId: pkg.id, status: pkg.status, orders: [], counts: { requested: 0, restored: 0, skipped: 0, failed: 0 },
        aborted: { reason: 'The stored package failed verification, so nothing was restored. No order data was changed.', verify },
      };
      await this.record('FAILED', 'RESTORE', { trigger: 'MANUAL', actorId: input.actorId, orderIds: input.orderIds ?? [] }, pkg.id, res, startedAt);
      return res;
    }
    const { bundles } = readPackageBundles(read.buf);
    const byId = new Map(entries.map((e) => [e.orderId, e]));

    const outcomes: OrderOutcome[] = [];
    let targets: string[];
    if (input.orderIds && input.orderIds.length) {
      targets = [...new Set(input.orderIds)];
    } else {
      targets = entries.filter((e) => e.status === 'OFFLOADED').map((e) => e.orderId);
    }
    for (const id of targets) {
      const ent = byId.get(id);
      const b = bundles.get(id);
      if (!ent || !b) {
        outcomes.push({ orderId: id, orderNumber: null, outcome: 'SKIPPED', code: 'NOT_IN_PACKAGE', message: 'This order is not part of the package.' });
        continue;
      }
      outcomes.push(await this.restoreOne(pkg, ent, b.bundle, input.actorId));
    }
    const status = await this.refreshStatus(pkg.id);
    const res: RestoreResult = {
      packageId: pkg.id, status, orders: outcomes, source: read.source,
      counts: {
        requested: targets.length,
        restored: outcomes.filter((o) => o.outcome === 'RESTORED').length,
        skipped: outcomes.filter((o) => o.outcome === 'SKIPPED').length,
        failed: outcomes.filter((o) => o.outcome === 'FAILED').length,
      },
    };
    const bad = res.counts.failed + res.counts.skipped;
    await this.record(bad === 0 ? 'SUCCESS' : res.counts.restored > 0 ? 'PARTIAL' : 'FAILED', 'RESTORE', { trigger: 'MANUAL', actorId: input.actorId, orderIds: targets }, pkg.id, res, startedAt);
    return res;
  }

  private async restoreOne(pkg: PackageRecord, entry: EntryRecord, bundle: OrderBundle, actorId: string | null): Promise<OrderOutcome> {
    const base = { orderId: entry.orderId, orderNumber: entry.orderNumber };
    try {
      return await this.store.transaction(async (tx): Promise<OrderOutcome> => {
        const now = this.now();
        // the row lock serialises concurrent restores of the same order: the second one sees the first one's result
        const lock = await tx.lockOrder(entry.orderId);
        const ent = await tx.getEntry(pkg.id, entry.orderId);
        if (!ent) return { ...base, outcome: 'SKIPPED', code: 'NOT_IN_PACKAGE', message: 'This order is not part of the package.' };
        if (ent.status === 'RESTORED') return { ...base, outcome: 'SKIPPED', code: 'ALREADY_RESTORED', message: 'Already restored from this package; nothing was changed.' };
        if (ent.status !== 'OFFLOADED') return { ...base, outcome: 'SKIPPED', code: 'NOT_OFFLOADED', message: 'This order was never removed from the database, so there is nothing to restore.' };

        const look = await tx.restoreLookups(bundle, !!lock);
        const plan = planRestore(bundle, lock ? { id: lock.id, offloadedAt: lock.offloadedAt ?? null, offloadPackageId: lock.offloadPackageId, deletedAt: lock.deletedAt ?? null, itemCount: lock.itemCount } : null, pkg.id, look);
        if (plan.errors.length) {
          return { ...base, outcome: 'FAILED', code: plan.errors[0].code, message: plan.errors.map((e) => e.message).join(' ') };
        }
        await tx.applyRestore(bundle, plan, { packageId: pkg.id, packageCode: pkg.code, actorId, now });

        // prove the restore: what is in the database now must equal what the package holds
        const live = await tx.loadCore(entry.orderId);
        if (live.items.length !== bundle.items.length || live.payments.length !== bundle.payments.length || !!live.invoice !== !!bundle.invoice) {
          throw new RestoreVerifyError('record counts differ after restore');
        }
        if (!plan.adjusted && coreDigest(live) !== entry.coreSha256) throw new RestoreVerifyError('restored data does not match the package');
        await tx.patchEntry(pkg.id, entry.orderId, { status: 'RESTORED', restoredAt: now, restoredById: actorId, note: plan.warnings.join(' ') || null });
        return { ...base, outcome: 'RESTORED', warnings: plan.warnings.length ? plan.warnings : undefined };
      });
    } catch (e) {
      this.log.error(`restore failed for ${entry.orderNumber}: ${errName(e)}`);
      const verifyFail = e instanceof RestoreVerifyError;
      const msg = verifyFail
        ? 'The restored data did not match the package, so the restore was rolled back. The order is unchanged.'
        : 'The restore failed and was rolled back. The order is unchanged.';
      await this.store.patchEntry(pkg.id, entry.orderId, { note: `Last restore attempt failed (${verifyFail ? 'VERIFY_FAILED' : 'RESTORE_FAILED'})` }).catch(() => undefined);
      return { ...base, outcome: 'FAILED', code: verifyFail ? 'VERIFY_FAILED' : 'RESTORE_FAILED', message: msg };
    }
  }

  // ---------------------------------------------------------------------------------------------------- auto
  /** One automatic pass. Builds at most one package of up to `batchSize` eligible orders. */
  async runAuto(settingsRaw: unknown): Promise<{ ran: boolean; reason?: string; considered: number; eligible: number; result: CreateResult | null }> {
    const s: OffloadSettings = normalizeSettings(settingsRaw);
    if (!s.enabled) return { ran: false, reason: 'DISABLED', considered: 0, eligible: 0, result: null };
    const now = this.now();
    const cutoff = ageCutoff(now, s.minAgeDays);
    const candidates = await this.store.findAutoCandidates(cutoff, s.batchSize * 3);
    const facts = await this.store.loadFacts(candidates);
    const eligible: string[] = [];
    for (const id of candidates) {
      const f = facts.get(id);
      if (f && evaluateEligibility(f, now, s.minAgeDays).eligible) eligible.push(id);
      if (eligible.length >= s.batchSize) break;
    }
    if (eligible.length === 0) return { ran: true, considered: candidates.length, eligible: 0, result: null };
    const result = await this.createPackage({ orderIds: eligible, offload: true, trigger: 'AUTO', actorId: null, minAgeDays: s.minAgeDays });
    return { ran: true, considered: candidates.length, eligible: eligible.length, result };
  }

  // ---------------------------------------------------------------------------------------------------- 07C: space + cleanup
  private async assertSpace(size: number): Promise<void> {
    for (const st of [this.storage, this.secondary]) {
      if (!st?.freeBytes) continue;
      const free = await st.freeBytes().catch(() => null);
      if (free === null) {
        this.log.warn('free disk space could not be checked for an archive location; continuing (writes are still verified)');
        continue;
      }
      if (free < size + this.minFreeBytes) throw new InsufficientSpaceError('not enough free space');
    }
  }

  /**
   * Housekeeping, safe to run on every scheduler tick (even with automatic offloading disabled):
   *  1. packages stuck in BUILDING past the cutoff become FAILED (no order data is touched; none was removed at that stage);
   *  2. archive files of FAILED packages are removed from BOTH locations.
   * A file is deleted only when its package is FAILED, has no entry beyond PACKAGED, is not being built by this process and
   * its key is not used by another package. Valid (EXPORTED/OFFLOADED/...) packages are never candidates.
   */
  async cleanupStaleBuilding(olderThan: Date): Promise<{ markedFailed: number; packagesCleaned: number; filesRemoved: number; skipped: number; errors: number }> {
    const out = { markedFailed: 0, packagesCleaned: 0, filesRemoved: 0, skipped: 0, errors: 0 };
    let stale: { id: string; storageKey: string | null }[] = [];
    try {
      stale = await this.store.failStaleBuilding(olderThan, [...this.activeBuilds]);
      out.markedFailed = stale.length;
    } catch (e) {
      this.log.error(`stale BUILDING cleanup could not mark packages: ${errName(e)}`);
      out.errors++;
    }
    let failed: { id: string; storageKey: string }[] = [];
    try {
      failed = await this.store.listFailedWithKeys(200);
    } catch (e) {
      this.log.error(`could not list failed packages: ${errName(e)}`);
      out.errors++;
    }
    const ids = [...new Set([...stale.map((s) => s.id), ...failed.map((f) => f.id)])];
    for (const id of ids) {
      try {
        const r = await this.reclaimFailedFiles(id);
        if (r === 'skipped') out.skipped++;
        else if (r.removed > 0 || r.cleared) { out.packagesCleaned++; out.filesRemoved += r.removed; }
      } catch (e) {
        this.log.error(`archive cleanup failed for a package: ${errName(e)}`);
        out.errors++;
      }
    }
    return out;
  }

  private async reclaimFailedFiles(id: string): Promise<'skipped' | { removed: number; cleared: boolean }> {
    if (this.activeBuilds.has(id)) return 'skipped';
    const pkg = await this.store.getPackage(id);
    if (!pkg || pkg.status !== 'FAILED' || !pkg.storageKey) return 'skipped';
    const entries = await this.store.listEntries(id);
    if (entries.some((e) => e.status !== 'PACKAGED')) return 'skipped';
    if (await this.store.keyUsedByOther(pkg.storageKey, id)) return 'skipped';
    let removed = 0;
    let allGone = true;
    for (const st of [this.storage, this.secondary]) {
      if (!st) continue;
      try {
        if (await st.exists(pkg.storageKey)) {
          await st.remove(pkg.storageKey);
          if (await st.exists(pkg.storageKey)) allGone = false;
          else removed++;
        }
      } catch {
        allGone = false;
      }
    }
    // forget the key only when no file is left anywhere, so an incomplete cleanup is retried on the next tick
    if (allGone) await this.store.updatePackage(id, { storageKey: null });
    return { removed, cleared: allGone };
  }

  // ---------------------------------------------------------------------------------------------------- helpers
  private async mustGet(id: string): Promise<PackageRecord> {
    const p = await this.store.getPackage(id);
    if (!p) throw new OffloadError('Package not found.', 'NOT_FOUND');
    return p;
  }

  /** Recomputes the package status from its entries and stores it. */
  private async refreshStatus(packageId: string): Promise<PackageStatus> {
    const entries = await this.store.listEntries(packageId);
    const status = derivePackageStatus(entries);
    const off = entries.some((e) => e.offloadedAt);
    await this.store.updatePackage(packageId, { status, ...(off ? { offloadedAt: entries.map((e) => e.offloadedAt).filter(Boolean).sort((a, b) => +a! - +b!)[0] ?? this.now() } : {}) });
    return status;
  }

  private async record(status: RunRecord['status'], kind: RunRecord['kind'], input: { trigger: 'MANUAL' | 'AUTO'; actorId: string | null; orderIds: string[] }, packageId: string | null, result: any, startedAt: Date) {
    const c = result?.counts ?? result?.res?.counts ?? { requested: input.orderIds.length, skipped: 0, failed: 0 };
    try {
      await this.store.recordRun({
        kind: input.trigger === 'AUTO' && kind === 'OFFLOAD' ? 'AUTO' : kind, trigger: input.trigger, actorId: input.actorId, packageId, status,
        requested: c.requested ?? 0, succeeded: c.offloaded ?? c.restored ?? c.packaged ?? 0, skipped: c.skipped ?? 0, failed: c.failed ?? 0,
        result: { counts: c, orders: (result?.orders ?? result?.res?.orders ?? []).slice(0, 500), error: result?.error }, startedAt,
      });
    } catch (e) {
      this.log.warn(`could not record offload run: ${errName(e)}`);
    }
  }
}

class RestoreVerifyError extends Error {}
