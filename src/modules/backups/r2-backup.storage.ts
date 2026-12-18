import { createHmac, createHash } from 'node:crypto';
import { createWriteStream, readFileSync, promises as fs } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { basename, join } from 'node:path';
import { decryptBackupFile, encryptBackupFile, loadBackupKey, sha256File } from './backup-crypto';

export interface R2BackupConfig {
  endpoint: string; bucket: string; region: string; accessKeyId: string; secretAccessKey: string;
  prefix: string; retryLimit: number; partSizeBytes: number; timeoutMs: number;
}
export interface BackupRemotePort {
  uploadBackup(input: { file: string; fileName: string; kind: string; database: string }): Promise<{ manifest: Record<string, unknown>; localPlainSha256: string; localPlainBytes: number }>;
  downloadVerified(fileName: string, workDir: string): Promise<{ file: string; manifest: Record<string, any> }>;
  deleteBackup(fileName: string): Promise<void>;
  listBackups(): Promise<Array<{ key: string; sizeBytes: number; lastModified: string | null }>>;
}

type FetchLike = typeof fetch;
const xmlDecode = (s: string) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'");
const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const hex = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const safeBackupName = (name: string) => /^bikubuy-(?:daily|weekly|manual)-[0-9TZ-]+\.dump$/.test(name) || /^DBB-\d{8}-[0-9A-F]{6}\.dump$/.test(name);
const REMOTE_WORK_STALE_MS = 24 * 60 * 60 * 1000;
const hmac = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function readSecret(env: NodeJS.ProcessEnv, name: string): string {
  const file = env[`${name}_FILE`]?.trim();
  if (file) return readFileSync(file, 'utf8').trim();
  return (env[name] ?? '').trim();
}

async function ensurePrivateDirectory(path: string) {
  await fs.mkdir(path, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('Backup working directory is not a private regular directory.');
  await fs.chmod(path, 0o700);
}

/** Startup cleanup for only old, exact-name R2 working artifacts left by a hard process crash. */
export async function sweepStaleRemoteWork(root: string, now = new Date(), maxAgeMs = REMOTE_WORK_STALE_MS): Promise<number> {
  let removed = 0;
  const fileDir = join(root, '.remote-work');
  for (const name of await fs.readdir(fileDir).catch(() => [] as string[])) {
    if (!/^(?:bikubuy-(?:daily|weekly|manual)-[0-9TZ-]+|DBB-\d{8}-[0-9A-F]{6})\.dump\.\d+\.\d+\.enc$/.test(name)) continue;
    const path = join(fileDir, name); const st = await fs.lstat(path).catch(() => null);
    if (st?.isFile() && !st.isSymbolicLink() && now.getTime() - st.mtimeMs > maxAgeMs) { await fs.unlink(path); removed++; }
  }
  for (const dirName of ['.remote-verify-work', '.remote-restore-work']) {
    const base = join(root, dirName);
    for (const name of await fs.readdir(base).catch(() => [] as string[])) {
      const path = join(base, name); const st = await fs.lstat(path).catch(() => null);
      if (st?.isDirectory() && !st.isSymbolicLink() && /^DBB-\d{8}-[0-9A-F]{6}$/.test(name) && now.getTime() - st.mtimeMs > maxAgeMs) { await fs.rm(path, { recursive: true, force: false }); removed++; }
      if (dirName === '.remote-restore-work' && st?.isFile() && !st.isSymbolicLink() && name.endsWith('.restore.dump') && safeBackupName(name.slice(0, -'.restore.dump'.length)) && now.getTime() - st.mtimeMs > maxAgeMs) { await fs.unlink(path); removed++; }
    }
  }
  return removed;
}

export function r2ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): R2BackupConfig | null {
  const enabled = (env.BACKUP_REMOTE_ENABLED ?? 'false').trim().toLowerCase() === 'true';
  if (!enabled) return null;
  const endpoint = (env.BACKUP_REMOTE_ENDPOINT ?? '').trim();
  const bucket = (env.BACKUP_REMOTE_BUCKET ?? '').trim();
  const region = (env.BACKUP_REMOTE_REGION ?? 'auto').trim();
  const accessKeyId = readSecret(env, 'BACKUP_REMOTE_ACCESS_KEY_ID');
  const secretAccessKey = readSecret(env, 'BACKUP_REMOTE_SECRET_ACCESS_KEY');
  if (!endpoint || !bucket || !region || !accessKeyId || !secretAccessKey) throw new Error('Remote backups are enabled but R2 endpoint, bucket, region, access key, or secret key is missing.');
  let parsed: URL;
  try { parsed = new URL(endpoint); } catch { throw new Error('BACKUP_REMOTE_ENDPOINT must be an HTTPS S3-compatible endpoint.'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('BACKUP_REMOTE_ENDPOINT must be a clean HTTPS URL without credentials, query, or fragment.');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/.test(bucket)) throw new Error('BACKUP_REMOTE_BUCKET is invalid.');
  const retryLimit = boundedInt(env.BACKUP_REMOTE_RETRY_LIMIT, 3, 0, 10);
  const partSizeBytes = boundedInt(env.BACKUP_REMOTE_PART_SIZE_MB, 64, 8, 512) * 1024 * 1024;
  const prefix = (env.BACKUP_REMOTE_PREFIX ?? 'bikubuy/database').trim().replace(/^\/+|\/+$/g, '');
  if (!prefix || prefix.split('/').some((x) => !/^[A-Za-z0-9._-]+$/.test(x))) throw new Error('BACKUP_REMOTE_PREFIX contains unsupported characters.');
  return { endpoint: parsed.origin, bucket, region, accessKeyId, secretAccessKey, prefix, retryLimit, partSizeBytes, timeoutMs: boundedInt(env.BACKUP_REMOTE_TIMEOUT_MS, 600_000, 10_000, 7_200_000) };
}
function boundedInt(v: string | undefined, fallback: number, min: number, max: number) { const n = Number(v); return Number.isInteger(n) && n >= min ? Math.min(n, max) : fallback; }

/** Minimal S3 REST client using AWS Signature V4; R2 remains private and no ACL is set. */
export class CloudflareR2BackupStorage implements BackupRemotePort {
  private readonly endpoint: URL;
  private readonly cfg: R2BackupConfig;
  private readonly fetcher: FetchLike;
  private readonly env: NodeJS.ProcessEnv;
  constructor(cfg: R2BackupConfig, fetcher: FetchLike = fetch, env: NodeJS.ProcessEnv = process.env) {
    this.cfg = cfg; this.fetcher = fetcher; this.env = env; this.endpoint = new URL(cfg.endpoint);
  }

  private objectKey(fileName: string) {
    const legacy = /^bikubuy-(?:daily|weekly|manual)-(\d{4})-(\d{2})-/.exec(fileName);
    const phase09 = /^DBB-(\d{4})(\d{2})\d{2}-[0-9A-F]{6}\.dump$/.exec(fileName);
    const m = legacy ?? phase09; if (!m) throw new Error('Backup filename is invalid.');
    return `${this.cfg.prefix}/${m[1]}/${m[2]}/${fileName}.enc`;
  }
  private manifestKey(fileName: string) { return `${this.objectKey(fileName)}.manifest.json`; }
  private uri(key?: string) { return `${this.endpoint.pathname.replace(/\/$/, '')}/${enc(this.cfg.bucket)}${key ? `/${key.split('/').map(enc).join('/')}` : ''}` || '/'; }
  private async signed(method: string, key?: string, query: Record<string, string> = {}, headers: Record<string, string> = {}, body?: BodyInit, payloadHash?: string): Promise<Response> {
    const qs = Object.entries(query).map(([k,v]) => [enc(k), enc(v)] as const).sort(([a,av],[b,bv]) => a.localeCompare(b) || av.localeCompare(bv)).map(([k,v]) => `${k}=${v}`).join('&');
    const date = new Date(); const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, ''); const day = amzDate.slice(0, 8);
    const fullPath = this.uri(key); const host = this.endpoint.host;
    const lower: Record<string,string> = { host, 'x-amz-content-sha256': payloadHash ?? hex(''), 'x-amz-date': amzDate, ...Object.fromEntries(Object.entries(headers).map(([k,v]) => [k.toLowerCase().trim(), v.trim().replace(/\s+/g, ' ')])) };
    const names = Object.keys(lower).sort(); const canonicalHeaders = names.map((n) => `${n}:${lower[n]}\n`).join(''); const signedHeaders = names.join(';');
    const canonical = `${method}\n${fullPath}\n${qs}\n${canonicalHeaders}\n${signedHeaders}\n${lower['x-amz-content-sha256']}`;
    const scope = `${day}/${this.cfg.region}/s3/aws4_request`; const toSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${hex(canonical)}`;
    const kDate = hmac(`AWS4${this.cfg.secretAccessKey}`, day); const kRegion = hmac(kDate, this.cfg.region); const kService = hmac(kRegion, 's3'); const kSigning = hmac(kService, 'aws4_request');
    const signature = createHmac('sha256', kSigning).update(toSign).digest('hex');
    const auth = `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const url = `${this.endpoint.origin}${fullPath}${qs ? `?${qs}` : ''}`;
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs); timer.unref?.();
    try {
      return await this.fetcher(url, { method, headers: { ...lower, Authorization: auth }, body, signal: controller.signal, ...(body && typeof body !== 'string' && !(body instanceof Buffer) ? { duplex: 'half' } as any : {}) });
    } finally { clearTimeout(timer); }
  }

  private async request(method: string, key?: string, query: Record<string,string> = {}, headers: Record<string,string> = {}, body?: BodyInit, hash?: string): Promise<Response> {
    let last: unknown;
    for (let attempt = 0; attempt <= this.cfg.retryLimit; attempt++) {
      let r: Response;
      try { r = await this.signed(method, key, query, headers, body, hash); }
      catch (e) { last = e; if (attempt === this.cfg.retryLimit) break; await new Promise((resolve) => setTimeout(resolve, Math.min(250 * 2 ** attempt, 4000))); continue; }
      if (r.ok) return r;
      if (![408, 429, 500, 502, 503, 504].includes(r.status)) throw new Error(`R2 request failed with HTTP ${r.status}.`);
      await r.body?.cancel().catch(() => undefined); last = new Error(`R2 temporary HTTP ${r.status}`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(250 * 2 ** attempt, 4000)));
    }
    throw new Error(`R2 request failed after ${this.cfg.retryLimit + 1} attempt(s): ${last instanceof Error && /HTTP \d+/.test(last.message) ? last.message : 'network error'}`);
  }

  async uploadBackup(input: { file: string; fileName: string; kind: string; database: string }) {
    if (!safeBackupName(input.fileName)) throw new Error('Backup filename is invalid.');
    const key = await loadBackupKey(this.env); const original = await sha256File(input.file);
    if (!original.bytes) throw new Error('Refusing to upload an empty backup.');
    const dir = join(this.env.BACKUP_DIR || '/var/backups/bikubuy', '.remote-work'); await ensurePrivateDirectory(dir);
    const encryptedPath = join(dir, `${input.fileName}.${process.pid}.${Date.now()}.enc`);
    try {
      await encryptBackupFile(input.file, encryptedPath, key.key); const encrypted = await sha256File(encryptedPath); const objectKey = this.objectKey(input.fileName);
      try {
        await this.putFile(objectKey, encryptedPath, encrypted, { sha256: encrypted.sha256, 'backup-id': basename(input.fileName, '.dump'), 'key-version': key.version });
        const head = await this.request('HEAD', objectKey); const remoteSize = Number(head.headers.get('content-length')); const remoteSha = head.headers.get('x-amz-meta-sha256');
        if (remoteSize !== encrypted.bytes || remoteSha !== encrypted.sha256) throw new Error('Remote backup verification failed (size or SHA-256 metadata mismatch).');
        const manifest = { version: 1, backupId: basename(input.fileName, '.dump'), createdAt: new Date().toISOString(), database: input.database, kind: input.kind, format: 'pg_dump-custom', source: 'postgres-vps', storage: 'cloudflare-r2', objectKey, manifestKey: this.manifestKey(input.fileName), originalBytes: original.bytes, originalSha256: original.sha256, encryptedBytes: encrypted.bytes, encryptedSha256: encrypted.sha256, encryption: 'AES-256-GCM', keyVersion: key.version, uploadStatus: 'UPLOADED', verificationStatus: 'VERIFIED' };
        const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
        await this.putBuffer(this.manifestKey(input.fileName), manifestBytes, { sha256: hex(manifestBytes), 'backup-id': manifest.backupId });
        const mh = await this.request('HEAD', this.manifestKey(input.fileName));
        if (Number(mh.headers.get('content-length')) !== manifestBytes.length || mh.headers.get('x-amz-meta-sha256') !== hex(manifestBytes)) throw new Error('Remote manifest verification failed.');
        return { manifest, localPlainSha256: original.sha256, localPlainBytes: original.bytes };
      } catch (e) { await this.deleteKey(this.manifestKey(input.fileName)).catch(() => undefined); await this.deleteKey(objectKey).catch(() => undefined); throw e; }
    } finally { await fs.unlink(encryptedPath).catch(() => undefined); }
  }

  async downloadVerified(fileName: string, workDir: string) {
    if (!safeBackupName(fileName)) throw new Error('Backup filename is invalid.');
    await ensurePrivateDirectory(workDir); const manifestKey = this.manifestKey(fileName); const manifestPath = join(workDir, `${basename(fileName)}.manifest.json`); const encryptedPath = join(workDir, `${basename(fileName)}.enc`); const plainPath = join(workDir, `${basename(fileName)}.restore.dump`);
    try {
      const mr = await this.request('GET', manifestKey); const mbytes = Buffer.from(await mr.arrayBuffer());
      if (mr.headers.get('x-amz-meta-sha256') !== hex(mbytes)) throw new Error('Remote manifest checksum verification failed.');
      const manifest = JSON.parse(mbytes.toString('utf8'));
      if (manifest.version !== 1 || manifest.objectKey !== this.objectKey(fileName) || manifest.manifestKey !== manifestKey || manifest.verificationStatus !== 'VERIFIED' || !/^[a-f0-9]{64}$/.test(manifest.encryptedSha256) || !/^[a-f0-9]{64}$/.test(manifest.originalSha256)) throw new Error('Remote backup manifest is invalid.');
      await fs.writeFile(manifestPath, mbytes, { flag: 'wx', mode: 0o600 });
      const r = await this.request('GET', manifest.objectKey); const out = createWriteStream(encryptedPath, { flags: 'wx', mode: 0o600 }); await pipeline(Readable.fromWeb(r.body as any), out); const encryptedHandle = await fs.open(encryptedPath, 'r+'); try { await encryptedHandle.sync(); } finally { await encryptedHandle.close(); }
      const remoteFile = await sha256File(encryptedPath); if (remoteFile.bytes !== manifest.encryptedBytes || remoteFile.sha256 !== manifest.encryptedSha256 || r.headers.get('x-amz-meta-sha256') !== manifest.encryptedSha256) throw new Error('Downloaded encrypted backup failed size or checksum verification.');
      const key = await loadBackupKey(this.env, String(manifest.keyVersion)); if (key.version !== manifest.keyVersion) throw new Error(`Backup requires encryption key version ${String(manifest.keyVersion)}.`);
      await decryptBackupFile(encryptedPath, plainPath, key.key); const plain = await sha256File(plainPath);
      if (plain.bytes !== manifest.originalBytes || plain.sha256 !== manifest.originalSha256) throw new Error('Decrypted backup failed size or checksum verification.');
      return { file: plainPath, manifest };
    } catch (e) { await Promise.all([fs.unlink(manifestPath), fs.unlink(encryptedPath), fs.unlink(plainPath)].map((p) => p.catch(() => undefined))); throw e; }
    finally { await fs.unlink(manifestPath).catch(() => undefined); await fs.unlink(encryptedPath).catch(() => undefined); }
  }

  async deleteBackup(fileName: string) {
    if (!safeBackupName(fileName)) throw new Error('Backup filename is invalid.');
    await this.deleteKey(this.manifestKey(fileName)); await this.deleteKey(this.objectKey(fileName));
  }

  async listBackups() {
    const out: Array<{ key: string; sizeBytes: number; lastModified: string | null }> = []; let token = '';
    do {
      const q: Record<string,string> = { 'list-type': '2', prefix: `${this.cfg.prefix}/` }; if (token) q['continuation-token'] = token;
      const r = await this.request('GET', undefined, q); const xml = await r.text();
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) { const b = m[1]; const key = xmlDecode(/<Key>([\s\S]*?)<\/Key>/.exec(b)?.[1] ?? ''); const size = Number(/<Size>(\d+)<\/Size>/.exec(b)?.[1]); const modified = /<LastModified>([^<]+)<\/LastModified>/.exec(b)?.[1] ?? null; if (key.startsWith(`${this.cfg.prefix}/`) && Number.isSafeInteger(size)) out.push({ key, sizeBytes: size, lastModified: modified }); }
      token = xmlDecode(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '');
    } while (token);
    return out;
  }

  private async putFile(key: string, file: string, info: { sha256: string; bytes: number }, metadata: Record<string,string>) {
    const headers = { 'content-type': 'application/octet-stream', 'x-amz-meta-sha256': info.sha256, ...Object.fromEntries(Object.entries(metadata).map(([k,v]) => [`x-amz-meta-${k}`, v])) };
    if (info.bytes < this.cfg.partSizeBytes) {
      const body = await fs.readFile(file); if (body.length !== info.bytes || hex(body) !== info.sha256) throw new Error('Encrypted backup changed before R2 upload.');
      await this.request('PUT', key, {}, headers, body, info.sha256); return;
    }
    let uploadId = '';
    try {
      const start = await this.request('POST', key, { uploads: '' }, headers); const xml = await start.text(); uploadId = xmlDecode(/<UploadId>([\s\S]*?)<\/UploadId>/.exec(xml)?.[1] ?? ''); if (!uploadId) throw new Error('R2 multipart upload did not return an upload id.');
      const parts: Array<{ PartNumber: number; ETag: string }> = []; const fd = await fs.open(file, 'r');
      try { const count = Math.ceil(info.bytes / this.cfg.partSizeBytes); for (let i = 0; i < count; i++) { const size = Math.min(this.cfg.partSizeBytes, info.bytes - i * this.cfg.partSizeBytes); const buf = Buffer.alloc(size); const read = await fd.read(buf, 0, size, i * this.cfg.partSizeBytes); if (read.bytesRead !== size) throw new Error('Encrypted backup changed during R2 upload.'); const part = await this.request('PUT', key, { partNumber: String(i + 1), uploadId }, {}, buf, hex(buf)); parts.push({ PartNumber: i + 1, ETag: part.headers.get('etag') ?? '' }); } } finally { await fd.close(); }
      const xmlComplete = `<CompleteMultipartUpload>${parts.map((p) => `<Part><PartNumber>${p.PartNumber}</PartNumber><ETag>${xmlEscape(p.ETag)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
      await this.request('POST', key, { uploadId }, { 'content-type': 'application/xml' }, xmlComplete, hex(xmlComplete));
      // Multipart object metadata must be set at initiation, so metadata is supplied there.
    } catch (e) { if (uploadId) await this.request('DELETE', key, { uploadId }).catch(() => undefined); throw e; }
  }

  private async putBuffer(key: string, value: Buffer, metadata: Record<string,string>) {
    const body = new Uint8Array(value.byteLength);
    body.set(value);
    await this.request('PUT', key, {}, { 'content-type': 'application/json', 'x-amz-meta-sha256': metadata.sha256, 'x-amz-meta-backup-id': metadata['backup-id'] }, body, hex(value));
  }
  private async deleteKey(key: string) {
    let last: unknown;
    for (let attempt = 0; attempt <= this.cfg.retryLimit; attempt++) {
      let r: Response;
      try {
        r = await this.signed('DELETE', key);
      } catch (e) {
        last = e;
        if (attempt === this.cfg.retryLimit) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(250 * 2 ** attempt, 4000)));
        continue;
      }
      if (r.ok || r.status === 404) return;
      if (![408, 429, 500, 502, 503, 504].includes(r.status)) throw new Error(`R2 deletion failed with HTTP ${r.status}.`);
      await r.body?.cancel().catch(() => undefined);
      last = new Error(`R2 temporary HTTP ${r.status}`);
      if (attempt < this.cfg.retryLimit) await new Promise((resolve) => setTimeout(resolve, Math.min(250 * 2 ** attempt, 4000)));
    }
    throw new Error(`R2 deletion failed after ${this.cfg.retryLimit + 1} attempt(s): ${last instanceof Error && /HTTP \d+/.test(last.message) ? last.message : 'network error'}`);
  }
}
