/**
 * PHASE 09CB — CSV archive verification engine (09A archives). Pure Node: no Nest, no Prisma, no database.
 *
 * READ-ONLY. The archive and its `.integrity.json` are opened read-only (O_NOFOLLOW), nothing is extracted to disk, nothing is written
 * next to them, and nothing is deleted. All work is streamed: the ZIP is hashed in 1 MiB chunks and every entry is inflated into hashers
 * (see csv-archive.verify-zip.ts); only manifest.json (capped) is held in memory.
 *
 * A checksum match is NOT enough. A run is VERIFIED only when ALL of these pass:
 *   1. the archive and its integrity record are found and are regular files (no symlinks, no path taken from a request),
 *   2. size and SHA-256 of the exact stored ZIP equal the 09CA record,
 *   3. the ZIP structure is sound (end record, central directory, local headers, no overlap, safe unique names, no zip64/encryption/symlinks,
 *      limits respected) and EVERY entry inflates to its declared size with a matching CRC-32,
 *   4. manifest.json exists, is readable JSON of the expected type/version/code, and its SHA-256 equals the one in the integrity record,
 *   5. every manifest file entry exists in the ZIP with the recorded size and SHA-256; no ZIP entry is missing, unexpected or renamed;
 *      the manifest's own digest over the files matches the files actually read,
 *   6. the archive file did not change while it was being verified.
 * An archive without a checksum (made before 09CA) is still structurally checked, but the best it can reach is NOT_AVAILABLE.
 */
import type { CsvArchiveStorage } from './csv-archive.storage';
import { isValidCode } from './csv-archive.storage';
import { CSV_ARCHIVE_FORMAT_VERSION, CSV_ARCHIVE_TYPE } from './csv-archive.tables';
import { filesDigest } from './csv-archive.engine';
import { DEFAULT_ZIP_LIMITS, ZipInspectError, inspectZip, zipNameProblem } from './csv-archive.verify-zip';
import type { InspectedEntry, ZipLimits } from './csv-archive.verify-zip';
import { IntegrityError, isChecksummed, isSha256Hex, normalizeIntegrity, sha256Buffer } from '../../common/integrity/archive-integrity';
import type { IntegrityMeta } from '../../common/integrity/archive-integrity';
import { CheckCollector, bindingFileFields } from '../../common/integrity/archive-verification';
import type { EngineOutcome, FailureCode } from '../../common/integrity/archive-verification';
import type { OpenedFile } from '../../common/integrity/safe-file';
import { AbortedError, openRegularFile, readSmallFile, sha256Handle, stillSameFile, throwIfAborted } from '../../common/integrity/safe-file';
import type { VerifyContext } from '../../common/integrity/verification-runner';

export const MANIFEST_NAME = 'manifest.json';
const RECORD_MAX_BYTES = 256 * 1024;

export interface CsvVerifyConfig { timeoutMs: number; maxArchiveBytes: number; manifestMaxBytes: number; zip: Omit<ZipLimits, 'keep'> }

export function csvVerifyConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CsvVerifyConfig {
  const num = (v: string | undefined, d: number, lo: number, hi: number) => { const x = Number(v); return v !== undefined && v !== '' && Number.isFinite(x) && x >= lo ? Math.min(Math.floor(x), hi) : d; };
  const totalMb = num(env.CSV_ARCHIVE_VERIFY_MAX_UNCOMPRESSED_MB, DEFAULT_ZIP_LIMITS.maxTotalBytes / 1048576, 16, 262144);
  return {
    timeoutMs: num(env.CSV_ARCHIVE_VERIFY_TIMEOUT_MS, 30 * 60 * 1000, 10_000, 6 * 60 * 60 * 1000),
    maxArchiveBytes: num(env.CSV_ARCHIVE_VERIFY_MAX_BYTES, 4 * 1024 * 1024 * 1024 + 64 * 1024 * 1024, 1024 * 1024, 64 * 1024 * 1024 * 1024),
    manifestMaxBytes: 4 * 1024 * 1024,
    zip: { ...DEFAULT_ZIP_LIMITS, maxEntries: num(env.CSV_ARCHIVE_VERIFY_MAX_ENTRIES, DEFAULT_ZIP_LIMITS.maxEntries, 10, 20000), maxTotalBytes: totalMb * 1048576, maxEntryBytes: Math.min(DEFAULT_ZIP_LIMITS.maxEntryBytes, totalMb * 1048576) },
  };
}

export const CSV_LIMITATIONS: string[] = [
  'A successful verification proves the archive is readable, internally consistent and unchanged since its checksum was generated. It does not prove the exported data is complete or correct, and it is not a restore test (Phase 09D).',
  'The checksum record is stored next to the archive: someone who can rewrite both the archive and its record can defeat the check.',
  'Record counts in manifest.json are not recounted from the CSV rows.',
];

type RecordState = { state: 'ABSENT' } | { state: 'INVALID'; message: string } | { state: 'OK'; integrity: IntegrityMeta; manifestSha256: string | null };

async function readRecord(storage: CsvArchiveStorage, code: string): Promise<RecordState> {
  let text: Buffer;
  try { text = await readSmallFile(storage.integrityPathOf(code), RECORD_MAX_BYTES); } catch (e) {
    if (e instanceof IntegrityError && e.kind === 'MISSING') return { state: 'ABSENT' };
    return { state: 'INVALID', message: 'The integrity record could not be read as a regular file.' };
  }
  let doc: any;
  try { doc = JSON.parse(text.toString('utf8')); } catch { return { state: 'INVALID', message: 'The integrity record is not valid JSON.' }; }
  if (!doc || typeof doc !== 'object' || doc.archiveCode !== code || doc.file !== `${code}.zip`) return { state: 'INVALID', message: 'The integrity record does not belong to this archive.' };
  const integrity = normalizeIntegrity(doc.integrity);
  const m = typeof doc.manifestSha256 === 'string' ? doc.manifestSha256 : null;
  if (m !== null && !isSha256Hex(m)) return { state: 'INVALID', message: 'The integrity record holds a malformed manifest checksum.' };
  return { state: 'OK', integrity, manifestSha256: m };
}

const show = (s: unknown): string => String(s ?? '').replace(/[\u0000-\u001F\u007F]/g, '?').slice(0, 80);
const listNames = (names: string[]): string => { const s = names.slice(0, 5).map(show).join(', '); return names.length > 5 ? `${s} and ${names.length - 5} more` : s; };

interface ManifestFile { name: string; bytes: number; sha256: string | null }

export async function verifyCsvArchive(deps: { storage: CsvArchiveStorage; cfg: CsvVerifyConfig }, code: string, ctx: VerifyContext): Promise<EngineOutcome> {
  const { storage, cfg } = deps;
  const c = new CheckCollector([storage.root]);
  const details: Record<string, unknown> = {};
  const done = (clean: 'VERIFIED' | 'NOT_AVAILABLE', binding: EngineOutcome['binding'] = null): EngineOutcome => ({ outcome: c.failed ? 'VERIFICATION_FAILED' : clean, failures: c.failures, checks: c.checks, details, binding, limitations: CSV_LIMITATIONS });
  ctx.addSecret(storage.root);

  if (!isValidCode(code)) { c.fail('ARCHIVE_NOT_FOUND', 'The archive code is not valid.'); return done('NOT_AVAILABLE'); }
  const archivePath = storage.pathOf(code);
  ctx.addSecret(archivePath);

  // ---- 1. locate (regular file, no symlink)
  let file: OpenedFile;
  try { file = await openRegularFile(archivePath); } catch (e) {
    const k = e instanceof IntegrityError ? e.kind : 'READ_FAILED';
    const fc: FailureCode = k === 'MISSING' ? 'ARCHIVE_NOT_FOUND' : k === 'NOT_A_FILE' ? 'ARCHIVE_NOT_A_FILE' : 'ARCHIVE_UNREADABLE';
    c.fail(fc, fc === 'ARCHIVE_NOT_FOUND' ? 'The archive file does not exist.' : fc === 'ARCHIVE_NOT_A_FILE' ? 'The archive path is not a regular file.' : 'The archive file cannot be read.');
    return done('NOT_AVAILABLE');
  }
  try {
    c.pass('ARCHIVE_LOCATED', 'The archive file was found and is a regular file.');
    details.archiveBytes = file.size;
    const rec = await readRecord(storage, code);
    let integrity: IntegrityMeta | null = null;
    let recordedManifestSha: string | null = null;
    if (rec.state === 'OK') { integrity = rec.integrity; recordedManifestSha = rec.manifestSha256; }
    else if (rec.state === 'INVALID') c.fail('INTEGRITY_RECORD_INVALID', rec.message);
    const hasChecksum = !!integrity && isChecksummed(integrity);
    if (rec.state === 'OK' && !hasChecksum) c.skip('CHECKSUM_RECORD', 'The integrity record holds no checksum for this archive.');
    if (rec.state === 'OK' && hasChecksum && recordedManifestSha === null) c.fail('INTEGRITY_RECORD_INVALID', 'The integrity record does not hold the checksum of manifest.json.');

    if (file.size > cfg.maxArchiveBytes) { c.fail('FILE_TOO_LARGE', 'The archive is larger than the configured verification limit (CSV_ARCHIVE_VERIFY_MAX_BYTES). It was not examined.'); return done('NOT_AVAILABLE'); }
    throwIfAborted(ctx.signal);

    // ---- 2. size + SHA-256 of the exact stored ZIP
    if (hasChecksum && integrity) {
      const expect = integrity.checksum;
      if (file.size !== expect.bytes) c.fail('SIZE_MISMATCH', `The archive is ${file.size} bytes but its record says ${expect.bytes}.`); else c.pass('ARCHIVE_SIZE', 'The archive size matches its record.');
      try {
        const h = await sha256Handle(file.fh, { signal: ctx.signal });
        if (h.bytes !== file.size) c.fail('FILE_CHANGED_DURING_VERIFICATION', 'The archive changed while its checksum was being calculated.');
        else if (h.sha256 !== expect.value) c.fail('CHECKSUM_MISMATCH', 'The SHA-256 of the archive does not match the checksum recorded when it was created (the archive was modified, damaged or replaced).');
        else c.pass('ARCHIVE_CHECKSUM', 'The SHA-256 of the archive matches its record.');
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        c.fail('ARCHIVE_UNREADABLE', 'The archive could not be read completely while its checksum was calculated.');
      }
    } else {
      c.skip('ARCHIVE_SIZE', 'No recorded checksum to compare the archive with (archive made before checksums, or its record is missing/invalid).');
      c.skip('ARCHIVE_CHECKSUM', 'No recorded checksum to compare the archive with.');
    }

    // ---- 3. ZIP structure and every entry
    let entries: InspectedEntry[] = [];
    try {
      const z = await inspectZip(file.fh, file.size, { ...cfg.zip, keep: (n) => (n === MANIFEST_NAME ? cfg.manifestMaxBytes : 0) }, ctx.signal);
      entries = z.entries;
      details.entryCount = z.entries.length;
      details.uncompressedBytes = z.totalUncompressedBytes;
      c.pass('ZIP_STRUCTURE', `The ZIP structure is sound (${z.entries.length} entries, safe unique names, no zip64/encryption/links).`);
      for (const p of z.problems) c.fail(p.code, p.message);
      if (z.problems.length === 0) c.pass('ZIP_ENTRIES', 'Every entry decompresses to its declared size with a matching CRC-32.');
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      if (e instanceof ZipInspectError) c.fail(e.code, e.message);
      else c.fail('ARCHIVE_UNREADABLE', 'The archive could not be read as a ZIP file.');
    }

    // ---- 4/5. manifest and its entries
    let manifestIsGenerated = false;
    if (entries.length > 0) {
      const mEntry = entries.find((x) => x.name === MANIFEST_NAME) ?? null;
      if (!mEntry) c.fail('MANIFEST_MISSING', 'manifest.json is not in the archive.');
      else if (!mEntry.ok || !mEntry.data) c.fail('MANIFEST_UNREADABLE', mEntry.ok ? 'manifest.json is larger than the verification limit.' : 'manifest.json could not be read intact.');
      else {
        let manifest: any = null;
        try { manifest = JSON.parse(mEntry.data.toString('utf8')); } catch { c.fail('MANIFEST_INVALID', 'manifest.json is not valid JSON.'); }
        if (manifest) {
          manifestIsGenerated = Array.isArray(manifest.files) && manifest.files.some((f: any) => typeof f?.sha256 === 'string');
          checkManifest(c, manifest, code, mEntry, entries, { hasChecksum, recordedManifestSha }, details);
        }
        if (rec.state === 'ABSENT' && manifestIsGenerated) c.fail('INTEGRITY_RECORD_MISSING', 'This archive was made with checksums but its integrity record (.integrity.json) is missing.');
        else if (rec.state === 'ABSENT') c.skip('CHECKSUM_RECORD', 'This archive was made before checksums existed; there is no integrity record and nothing to verify against.');
      }
    } else if (rec.state === 'ABSENT') c.skip('CHECKSUM_RECORD', 'There is no integrity record for this archive.');

    // ---- 6. unchanged while verifying
    if (await stillSameFile(archivePath, file)) c.pass('ARCHIVE_UNCHANGED', 'The archive was not modified while it was being verified.');
    else c.fail('FILE_CHANGED_DURING_VERIFICATION', 'The archive changed while it was being verified.');

    const binding = hasChecksum && integrity ? { checksumSha256: integrity.checksum.value, checksumBytes: integrity.checksum.bytes, ...bindingFileFields(file) } : null;
    return done(hasChecksum && !c.checks.some((x) => x.status === 'SKIPPED') ? 'VERIFIED' : 'NOT_AVAILABLE', binding);
  } finally {
    await file.fh.close().catch(() => undefined);
  }
}

function checkManifest(c: CheckCollector, manifest: any, code: string, mEntry: InspectedEntry, entries: InspectedEntry[], rec: { hasChecksum: boolean; recordedManifestSha: string | null }, details: Record<string, unknown>): void {
  // identity
  const bad: string[] = [];
  if (manifest.archiveType !== CSV_ARCHIVE_TYPE) bad.push('archiveType');
  if (!Number.isInteger(manifest.formatVersion) || manifest.formatVersion < 1 || manifest.formatVersion > CSV_ARCHIVE_FORMAT_VERSION) bad.push('formatVersion');
  if (manifest.archiveCode !== code) bad.push('archiveCode');
  const files: ManifestFile[] = [];
  const other: ManifestFile[] = [];
  const names = new Set<string>();
  const readList = (raw: unknown, into: ManifestFile[], label: string) => {
    if (!Array.isArray(raw)) { bad.push(label); return; }
    for (const f of raw as any[]) {
      if (!f || typeof f.name !== 'string' || zipNameProblem(f.name) || f.name === MANIFEST_NAME || names.has(f.name) || !Number.isSafeInteger(f.bytes) || f.bytes < 0 || !(f.sha256 === null || f.sha256 === undefined || isSha256Hex(f.sha256))) { bad.push(`${label}[]`); continue; }
      names.add(f.name);
      into.push({ name: f.name, bytes: f.bytes, sha256: f.sha256 ?? null });
    }
  };
  readList(manifest.files, files, 'files');
  readList(manifest.otherFiles ?? [], other, 'otherFiles');
  if (files.length === 0) bad.push('files');
  if (bad.length) { c.fail('MANIFEST_INVALID', `manifest.json is not a valid 09A manifest (problem with: ${[...new Set(bad)].join(', ')}).`); return; }
  c.pass('MANIFEST_VALID', 'manifest.json is readable and has the expected type, version and archive code.');

  // checksum of manifest.json itself (kept outside the ZIP)
  const actualManifestSha = sha256Buffer(mEntry.data as Buffer);
  if (rec.recordedManifestSha !== null) {
    if (actualManifestSha !== rec.recordedManifestSha) c.fail('MANIFEST_CHECKSUM_MISMATCH', 'manifest.json does not match the checksum recorded when the archive was created (it was modified).');
    else c.pass('MANIFEST_CHECKSUM', 'manifest.json matches the checksum recorded when the archive was created.');
  } else c.skip('MANIFEST_CHECKSUM', 'No recorded checksum of manifest.json to compare with.');

  // entries vs manifest
  const expected = [...files, ...other];
  const byName = new Map(entries.map((e) => [e.name, e]));
  const expectedNames = new Set(expected.map((f) => f.name));
  expectedNames.add(MANIFEST_NAME);
  const missing = expected.filter((f) => !byName.has(f.name));
  const unexpected = entries.filter((e) => !expectedNames.has(e.name));
  const renamedFrom = new Set<string>(); const renamedTo = new Set<string>();
  for (const m of missing) {
    if (!m.sha256) continue;
    const u = unexpected.find((x) => !renamedTo.has(x.name) && x.sha256 === m.sha256 && x.uncompressedBytes === m.bytes);
    if (u) { renamedFrom.add(m.name); renamedTo.add(u.name); c.fail('ENTRY_RENAMED', `Entry "${show(m.name)}" is stored under a different name ("${show(u.name)}").`); }
  }
  const trulyMissing = missing.filter((m) => !renamedFrom.has(m.name));
  const trulyUnexpected = unexpected.filter((u) => !renamedTo.has(u.name));
  if (trulyMissing.length) c.fail('MANIFEST_ENTRY_MISSING', `${trulyMissing.length} file(s) listed in the manifest are not in the archive: ${listNames(trulyMissing.map((m) => m.name))}.`);
  if (trulyUnexpected.length) c.fail('MANIFEST_ENTRY_UNEXPECTED', `${trulyUnexpected.length} entr${trulyUnexpected.length === 1 ? 'y is' : 'ies are'} in the archive but not in the manifest: ${listNames(trulyUnexpected.map((u) => u.name))}.`);

  const sizeBad: string[] = []; const shaBad: string[] = []; const shaMissing: string[] = [];
  for (const f of expected) {
    const e = byName.get(f.name);
    if (!e || !e.ok) continue; // missing is reported above; an unreadable entry is already reported with its own code
    if (e.uncompressedBytes !== f.bytes) sizeBad.push(f.name);
    if (f.sha256 === null) { if (rec.hasChecksum) shaMissing.push(f.name); } else if (e.sha256 !== f.sha256) shaBad.push(f.name);
  }
  if (sizeBad.length) c.fail('MANIFEST_ENTRY_SIZE_MISMATCH', `${sizeBad.length} file(s) have a different size than the manifest records: ${listNames(sizeBad)}.`);
  if (shaBad.length) c.fail('MANIFEST_ENTRY_CHECKSUM_MISMATCH', `${shaBad.length} file(s) do not match the SHA-256 recorded in the manifest (modified or corrupted): ${listNames(shaBad)}.`);
  if (shaMissing.length) c.fail('MANIFEST_ENTRY_CHECKSUM_MISSING', `${shaMissing.length} file(s) have no SHA-256 in the manifest although the archive has a checksum: ${listNames(shaMissing)}.`);
  if (!trulyMissing.length && !trulyUnexpected.length && !renamedFrom.size && !sizeBad.length && !shaBad.length && !shaMissing.length) {
    if (!rec.hasChecksum && expected.every((f) => f.sha256 === null)) c.skip('MANIFEST_ENTRIES', 'The manifest of this older archive records no per-file checksums; entry names and sizes match.');
    else c.pass('MANIFEST_ENTRIES', `All ${expected.length} manifest entries are present with the recorded size and SHA-256; there are no missing, extra or renamed entries.`);
  }

  // digest over the constituent files (recomputed from what was actually read)
  const mi = manifest.integrity?.checksum;
  if (mi && mi.status === 'GENERATED' && isSha256Hex(mi.value)) {
    const list = expected.map((f) => ({ name: f.name, sha256: byName.get(f.name)?.sha256 ?? '' })).filter((x) => x.sha256);
    if (list.length !== expected.length) c.fail('MANIFEST_DIGEST_MISMATCH', 'The manifest digest could not be recomputed because some listed files could not be read.');
    else if (filesDigest(list) !== mi.value) c.fail('MANIFEST_DIGEST_MISMATCH', 'The digest of the package files recorded in the manifest does not match the files in the archive.');
    else c.pass('MANIFEST_DIGEST', 'The digest of the package files recorded in the manifest matches the files in the archive.');
  } else if (rec.hasChecksum) c.fail('MANIFEST_DIGEST_MISMATCH', 'The manifest does not carry the digest of the package files although the archive has a checksum.');
  else c.skip('MANIFEST_DIGEST', 'No package digest in the manifest of this older archive.');

  details.manifestFiles = expected.length;
  details.manifestFormatVersion = manifest.formatVersion;
  const t = manifest.totals && typeof manifest.totals === 'object' ? manifest.totals : null;
  if (t) details.manifestRecords = Object.values(t).filter((v) => Number.isSafeInteger(v)).reduce((n: number, v) => n + (v as number), 0);
}
