/**
 * PHASE 09CA — the integrity metadata contract shared by 09A CSV archives and 09B database backups (pure Node, no Nest/Prisma).
 *
 * Two INDEPENDENT facts are recorded, and a checksum is never mistaken for a verification:
 *
 *   checksum.status      GENERATED       a SHA-256 was computed from the final bytes when the archive was created
 *                        NOT_AVAILABLE   no checksum exists (records made before 09CA, a failed job, or a checksum that could not be stored)
 *   verification.status  NOT_VERIFIED    nobody has re-read the archive and compared it with its checksum yet   <- the ONLY value 09CA writes
 *                        VERIFIED        a verification run re-read the bytes and they matched                  <- reserved for 09CB
 *                        VERIFICATION_FAILED  a verification run found a mismatch / missing / unreadable file    <- reserved for 09CB
 *
 * A freshly generated checksum therefore reads GENERATED + NOT_VERIFIED. A SHA-256 only detects accidental change of the bytes since
 * it was computed; it does NOT prove the archive is complete, correct or restorable (restore validation is 09D).
 *
 * Backward compatibility: records written before 09CA carry `{ checksums:false, verified:false, note }` (09A) or
 * `{ checksum:false, verified:false, note }` (09B). `normalizeIntegrity` maps them (and anything malformed) to
 * NOT_AVAILABLE + NOT_VERIFIED. They are never reported as valid. Until 09CB can actually verify, a stored `VERIFIED` is NOT trusted
 * and is reported as NOT_VERIFIED (a stored VERIFICATION_FAILED is kept visible).
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import type { Readable } from 'node:stream';

export const INTEGRITY_CONTRACT_VERSION = 1;
export const CHECKSUM_ALGORITHM = 'SHA-256';
export const CHECKSUM_PHASE = '09CA';

export type ChecksumStatus = 'GENERATED' | 'NOT_AVAILABLE';
export type VerificationStatus = 'NOT_VERIFIED' | 'VERIFIED' | 'VERIFICATION_FAILED';
export const CHECKSUM_STATUSES: readonly ChecksumStatus[] = ['GENERATED', 'NOT_AVAILABLE'];
export const VERIFICATION_STATUSES: readonly VerificationStatus[] = ['NOT_VERIFIED', 'VERIFIED', 'VERIFICATION_FAILED'];

export interface ChecksumInfo {
  status: ChecksumStatus;
  algorithm: typeof CHECKSUM_ALGORITHM;
  /** lowercase hex, 64 chars; null unless GENERATED */
  value: string | null;
  /** size of the bytes that were hashed; null unless GENERATED */
  bytes: number | null;
  generatedAt: string | null;
  generatedBy: string | null;
  /** what the checksum covers, in words */
  scope: string | null;
  /** why it is NOT_AVAILABLE */
  reason: string | null;
}
export interface VerificationInfo {
  status: VerificationStatus;
  verifiedAt: string | null;
  detail: string | null;
}
export interface IntegrityMeta {
  contractVersion: number;
  checksum: ChecksumInfo;
  verification: VerificationInfo;
  /** legacy flags kept so existing readers (the 09A screen) keep working: checksums = "a checksum was generated"; verified is always false in 09CA */
  checksums: boolean;
  verified: boolean;
  note: string;
}

export const SHA256_HEX = /^[0-9a-f]{64}$/;
export const isSha256Hex = (v: unknown): v is string => typeof v === 'string' && SHA256_HEX.test(v);

const NOTE_GENERATED = 'A SHA-256 checksum was generated when this archive was created. It has NOT been verified yet (verification is Phase 09CB) and a checksum does not prove the archive is restorable (Phase 09D).';
const NOTE_MISSING = 'No checksum is available for this archive and it has NOT been verified.';

export function notAvailable(reason: string): IntegrityMeta {
  return {
    contractVersion: INTEGRITY_CONTRACT_VERSION,
    checksum: { status: 'NOT_AVAILABLE', algorithm: CHECKSUM_ALGORITHM, value: null, bytes: null, generatedAt: null, generatedBy: null, scope: null, reason },
    verification: { status: 'NOT_VERIFIED', verifiedAt: null, detail: null },
    checksums: false, verified: false, note: NOTE_MISSING,
  };
}

export function generated(i: { value: string; bytes: number; at: Date; scope: string }): IntegrityMeta {
  if (!isSha256Hex(i.value)) throw new IntegrityError('INVALID', 'The checksum is not a SHA-256 hex digest.');
  if (!Number.isSafeInteger(i.bytes) || i.bytes < 0) throw new IntegrityError('INVALID', 'The checksummed size is not valid.');
  return {
    contractVersion: INTEGRITY_CONTRACT_VERSION,
    checksum: { status: 'GENERATED', algorithm: CHECKSUM_ALGORITHM, value: i.value, bytes: i.bytes, generatedAt: i.at.toISOString(), generatedBy: CHECKSUM_PHASE, scope: i.scope, reason: null },
    verification: { status: 'NOT_VERIFIED', verifiedAt: null, detail: null },
    checksums: true, verified: false, note: NOTE_GENERATED,
  };
}

/**
 * Reads ANY stored integrity value (new contract, 09A legacy, 09B legacy, null, garbage) and returns the contract shape.
 * Never throws; never upgrades anything to a valid/verified state.
 */
export function normalizeIntegrity(raw: unknown, legacyReason = 'This record was created before checksums were introduced (Phase 09CA).'): IntegrityMeta {
  const r = raw as any;
  if (!r || typeof r !== 'object') return notAvailable(legacyReason);
  const c = r.checksum;
  if (c && typeof c === 'object' && c.status === 'GENERATED' && isSha256Hex(c.value) && Number.isSafeInteger(c.bytes) && c.bytes >= 0 && c.algorithm === CHECKSUM_ALGORITHM) {
    const base = generated({ value: c.value, bytes: c.bytes, at: new Date(typeof c.generatedAt === 'string' && !Number.isNaN(Date.parse(c.generatedAt)) ? c.generatedAt : 0), scope: typeof c.scope === 'string' ? c.scope : 'archive file' });
    base.checksum.generatedAt = typeof c.generatedAt === 'string' ? c.generatedAt : null;
    base.checksum.generatedBy = typeof c.generatedBy === 'string' ? c.generatedBy : null;
    const v = r.verification;
    // 09CA cannot verify: a stored VERIFIED is not trusted. A stored failure stays visible.
    if (v && typeof v === 'object' && v.status === 'VERIFICATION_FAILED') {
      base.verification = { status: 'VERIFICATION_FAILED', verifiedAt: typeof v.verifiedAt === 'string' ? v.verifiedAt : null, detail: typeof v.detail === 'string' ? v.detail.slice(0, 300) : null };
      base.note = 'A verification run reported a problem with this archive. Do not rely on it.';
    }
    return base;
  }
  if (c && typeof c === 'object' && c.status === 'NOT_AVAILABLE') return notAvailable(typeof c.reason === 'string' ? c.reason.slice(0, 300) : legacyReason);
  return notAvailable(legacyReason); // legacy { checksum(s): false, verified: false }, or anything unrecognised
}

/** A checksum can only be attached to something that really completed. */
export const isChecksummed = (i: IntegrityMeta): boolean => i.checksum.status === 'GENERATED' && isSha256Hex(i.checksum.value);

// ------------------------------------------------------------------------------------------------ hashing (streaming)
export type IntegrityErrorKind = 'MISSING' | 'UNREADABLE' | 'NOT_A_FILE' | 'READ_FAILED' | 'INVALID' | 'SIZE_CHANGED';
export class IntegrityError extends Error {
  readonly kind: IntegrityErrorKind;
  constructor(kind: IntegrityErrorKind, message: string) { super(message); this.kind = kind; this.name = 'IntegrityError'; }
}

/** SHA-256 of a stream, chunk by chunk (constant memory). Rejects when the stream errors: a partial hash is never returned. */
export function sha256Stream(input: Readable): Promise<{ sha256: string; bytes: number }> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    let bytes = 0;
    input.on('data', (chunk: Buffer | string) => { const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk; bytes += b.length; h.update(b); });
    input.on('error', (e: NodeJS.ErrnoException) => reject(mapFsError(e)));
    input.on('end', () => resolve({ sha256: h.digest('hex'), bytes }));
  });
}

export function mapFsError(e: NodeJS.ErrnoException): IntegrityError {
  if (e instanceof IntegrityError) return e;
  if (e?.code === 'ENOENT') return new IntegrityError('MISSING', 'The file does not exist.');
  if (e?.code === 'EACCES' || e?.code === 'EPERM') return new IntegrityError('UNREADABLE', 'The file cannot be read (permission denied).');
  if (e?.code === 'EISDIR') return new IntegrityError('NOT_A_FILE', 'The path is not a regular file.');
  return new IntegrityError('READ_FAILED', `The file could not be read completely (${e?.code ?? 'error'}).`);
}

/**
 * Streams a regular file through SHA-256. Never follows a symlink, and fails if the file's size changed while it was being read
 * (a file that is still being written must not get a checksum).
 */
export async function sha256File(path: string): Promise<{ sha256: string; bytes: number }> {
  let before;
  try { before = await fs.lstat(path); } catch (e) { throw mapFsError(e as NodeJS.ErrnoException); }
  if (!before.isFile()) throw new IntegrityError('NOT_A_FILE', 'The path is not a regular file.');
  const out = await sha256Stream(createReadStream(path, { highWaterMark: 1024 * 1024 }));
  let after;
  try { after = await fs.lstat(path); } catch (e) { throw mapFsError(e as NodeJS.ErrnoException); }
  if (after.size !== out.bytes || before.size !== out.bytes || before.mtimeMs !== after.mtimeMs) throw new IntegrityError('SIZE_CHANGED', 'The file changed while its checksum was being calculated.');
  return out;
}

export const sha256Buffer = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
