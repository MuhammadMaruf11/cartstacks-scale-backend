#!/usr/bin/env node
// Read-only source -> verification-volume handoff for one already verified 09B artifact.
// The source ecommerce volume is only read by tar; the verification API's own volume receives the copy.
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import pathPosix from 'node:path/posix';
import { lstat, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const HANDOFF = Object.freeze({
  id: 'DBB-20261210-AC52C5',
  bytes: 496518,
  sha256: '596da71458e13c0711058f4b97aaf03bfd2fe29191fd727527b6b87e4f79d6e4',
  sourceContainer: 'cartstacks_backend',
  targetContainer: 'bikubuy_backup_verify_api',
  targetProject: 'bikubuy-backup-verification',
  context: 'desktop-linux',
});

export function artifactPaths(root, id = HANDOFF.id) {
  const m = /^DBB-(\d{4})(\d{2})(\d{2})-([0-9A-F]{6})$/.exec(id);
  if (!m) throw new Error('Backup id is not an approved database-backup id.');
  const windowsAbsolute = path.win32.isAbsolute(root);
  if ((!pathPosix.isAbsolute(root) && !windowsAbsolute) || root.split(/[\\/]/).includes('..')) throw new Error('Backup storage root is unsafe.');
  root = root.replace(/\\/g, '/');
  const folder = `${m[1]}/${m[2]}/${id}`;
  return {
    root: root.replace(/\/+$/, ''),
    dump: `${root.replace(/\/+$/, '')}/${folder}/database.dump`,
    manifest: `${root.replace(/\/+$/, '')}/${folder}/manifest.json`,
    job: `${root.replace(/\/+$/, '')}/.jobs/${id}.json`,
    relativeDump: `${folder}/database.dump`,
    relativeManifest: `${folder}/manifest.json`,
    relativeJob: `.jobs/${id}.json`,
  };
}

export function backupRootFromEnv(env = {}) {
  const root = (env.DB_BACKUP_DIR || '').trim() || `${(env.BACKUP_DIR || '/var/backups/bikubuy').trim().replace(/\/+$/, '')}/db-backup`;
  if (!pathPosix.isAbsolute(root) || root.includes('\\') || root.split('/').includes('..')) throw new Error('Backup storage root is unsafe.');
  return root.replace(/\/+$/, '');
}

export function verifyRecordedArtifact(job, manifest, actual, expected = HANDOFF) {
  const checksum = job?.integrity?.checksum;
  const manifestChecksum = manifest?.integrity?.checksum;
  if (job?.id !== expected.id || job.status !== 'COMPLETED' || job.complete !== true ||
      job.sizeBytes !== expected.bytes || checksum?.status !== 'GENERATED' || checksum?.algorithm !== 'SHA-256' ||
      checksum?.bytes !== expected.bytes || checksum?.value !== expected.sha256) {
    throw new Error('Backup job metadata does not match the approved completed backup.');
  }
  if (manifest?.id !== expected.id || manifest.status !== 'COMPLETED' || manifest.complete !== true ||
      manifest.sizeBytes !== expected.bytes || manifestChecksum?.status !== 'GENERATED' ||
      manifestChecksum?.algorithm !== 'SHA-256' || manifestChecksum?.bytes !== expected.bytes ||
      manifestChecksum?.value !== expected.sha256) {
    throw new Error('Backup manifest does not match the approved completed backup.');
  }
  if (actual?.bytes !== expected.bytes || actual?.sha256 !== expected.sha256) {
    throw new Error('Backup archive size or SHA-256 does not match the approved record.');
  }
  return { id: expected.id, bytes: actual.bytes, sha256: actual.sha256 };
}

export async function verifyArtifactDirectory(root, id = HANDOFF.id, expected = HANDOFF) {
  const paths = artifactPaths(root, id);
  const [jobStat, manifestStat, dumpStat] = await Promise.all([lstat(paths.job), lstat(paths.manifest), lstat(paths.dump)]);
  for (const s of [jobStat, manifestStat, dumpStat]) if (!s.isFile() || s.isSymbolicLink()) throw new Error('A handoff artifact path is missing or is not a regular file.');
  const job = JSON.parse(await readFile(paths.job, 'utf8'));
  const manifest = JSON.parse(await readFile(paths.manifest, 'utf8'));
  const hash = createHash('sha256'); let bytes = 0;
  for await (const chunk of createReadStream(paths.dump)) { bytes += chunk.length; hash.update(chunk); }
  const actual = { bytes, sha256: hash.digest('hex') };
  verifyRecordedArtifact(job, manifest, actual, expected);
  return { ...actual, id };
}

function envMap(container) {
  return Object.fromEntries((container.Config?.Env ?? []).map((entry) => {
    const i = entry.indexOf('='); return [entry.slice(0, i), entry.slice(i + 1)];
  }));
}
const under = (p, root) => p === root || p.startsWith(`${root.replace(/\/$/, '')}/`);

const networkNames = (container) => Object.keys(container.NetworkSettings?.Networks ?? {});
const aliasesOf = (container) => new Set(Object.values(container.NetworkSettings?.Networks ?? {}).flatMap((n) => [container.Name?.slice(1), ...(n.Aliases ?? [])]).map((x) => String(x).toLowerCase()));

export function validateMountPlan(source, target, restore, sourcePg, protectedPg) {
  if (source.Name !== `/${HANDOFF.sourceContainer}` || target.Name !== `/${HANDOFF.targetContainer}`) throw new Error('Unexpected handoff container identity.');
  if (!String(restore.Config?.Image ?? '').startsWith('postgres:16')) throw new Error('Restore PostgreSQL is not version 16.');
  if (target.Config?.Labels?.['com.docker.compose.project'] !== HANDOFF.targetProject) throw new Error('Verification API is not in the approved Compose project.');
  const projectLabel = 'com.docker.compose.project';
  const labels = restore.Config?.Labels ?? {};
  const restoreDataPath = '/var/lib/postgresql/data';
  const tmpfs = restore.HostConfig?.Tmpfs ?? {};
  const dataIsTmpfs = Object.prototype.hasOwnProperty.call(tmpfs, restoreDataPath);
  const persistentDataMount = (restore.Mounts ?? []).some((m) => m.Destination === restoreDataPath && (m.Type === 'volume' || m.Type === 'bind'));
  if (restore.Name !== '/bikubuy_backup_verify_restore_pg' || restore.State?.Running !== true ||
      labels[projectLabel] !== HANDOFF.targetProject || labels['com.bikubuy.disposable'] !== 'true' ||
      labels['com.docker.compose.service'] !== 'verification-restore-pg' ||
      labels['com.bikubuy.purpose'] !== 'phase-09-harness-owned-restore-target' ||
      labels['com.bikubuy.restore-marker'] !== 'bikubuy-disposable-restore-env-v1' ||
      restore.State?.Health?.Status !== 'healthy' || !dataIsTmpfs || persistentDataMount) {
    throw new Error('Restore PostgreSQL is not the healthy, marker-labeled, tmpfs harness target.');
  }
  if (sourcePg.Name !== '/bikubuy_backup_verify_source_pg' || sourcePg.State?.Running !== true ||
      !String(sourcePg.Config?.Image ?? '').startsWith('postgres:16') ||
      sourcePg.Config?.Labels?.[projectLabel] !== HANDOFF.targetProject ||
      sourcePg.Config?.Labels?.['com.bikubuy.disposable'] !== 'true' ||
      sourcePg.Config?.Labels?.['com.bikubuy.purpose'] !== 'phase-09-backup-verification-source') {
    throw new Error('Synthetic source PostgreSQL identity is not proven.');
  }
  if (protectedPg.Name !== '/ecommerce_postgres' ||
      networkNames(restore).some((name) => networkNames(protectedPg).includes(name))) {
    throw new Error('Restore PostgreSQL shares a network with the protected ecommerce database.');
  }
  const sourceRoot = backupRootFromEnv(envMap(source));
  const targetRoot = backupRootFromEnv(envMap(target));
  const sourceMount = (source.Mounts ?? []).find((m) => m.Destination === '/var/backups/bikubuy' && m.Type === 'volume');
  if (!sourceMount || !under(sourceRoot, sourceMount.Destination)) throw new Error('Original backup volume mount could not be proven.');
  if ((target.Mounts ?? []).some((m) => m.Type === 'volume' && m.Name === sourceMount.Name && m.RW === true)) throw new Error('Verification API has write access to the original backup volume.');
  const targetMount = (target.Mounts ?? []).filter((m) => m.Type === 'volume' && under(targetRoot, m.Destination)).sort((a, b) => b.Destination.length - a.Destination.length)[0];
  if (!targetMount || targetMount.RW !== true || targetMount.Name === sourceMount.Name) throw new Error('Verification storage must be a distinct writable disposable volume.');

  const targetEnv = envMap(target);
  if (targetEnv.RESTORE_TEST_MARKER !== 'bikubuy-disposable-restore-env-v1') throw new Error('Disposable restore marker is missing or incorrect.');
  let u;
  try { u = new URL(targetEnv.RESTORE_TEST_ADMIN_URL); } catch { throw new Error('Disposable restore target URL is not configured.'); }
  const targetAuthority = `${u.hostname.toLowerCase()}:${u.port || '5432'}`;
  const allowed = (targetEnv.RESTORE_TEST_ALLOWED_TARGETS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const restoreNetworks = networkNames(restore);
  const sharedNetworks = networkNames(target).filter((name) => restoreNetworks.includes(name));
  if (!sharedNetworks.length || !aliasesOf(restore).has(u.hostname.toLowerCase()) ||
      !allowed.includes(targetAuthority) || allowed.length !== 1 || u.port !== '5432' || u.pathname !== '/postgres' || u.protocol !== 'postgresql:') {
    throw new Error('Disposable restore URL, network identity, and allowlist are not safe.');
  }
  const appDb = ['DATABASE_URL', 'DIRECT_URL', 'BACKUP_DATABASE_URL', 'DB_BACKUP_DATABASE_URL', 'PRODUCTION_DATABASE_URL', 'REHEARSAL_DATABASE_URL']
    .map((key) => targetEnv[key]).filter(Boolean).map((value) => { try { const x = new URL(value); return `${x.hostname.toLowerCase()}:${x.port || '5432'}`; } catch { return 'invalid'; } });
  if (appDb.includes(targetAuthority)) throw new Error('Restore target resolves to an application database.');
  for (const binding of restore.NetworkSettings?.Ports?.['5432/tcp'] ?? []) if (binding.HostIp !== '127.0.0.1' && binding.HostIp !== '::1') throw new Error('Restore PostgreSQL is published outside loopback.');
  return { sourceRoot, targetRoot, sourceVolume: sourceMount.Name, targetVolume: targetMount.Name, targetAuthority, sharedNetwork: sharedNetworks[0] };
}

function docker(args, options = {}) {
  try { return execFileSync('docker.exe', ['--context', HANDOFF.context, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }); }
  catch { throw new Error('Docker preflight command failed; no artifact was handed off.'); }
}
function inspect(name) { return JSON.parse(docker(['inspect', name]))[0]; }

const sourceReadScript = `const fs=require('fs'),crypto=require('crypto'),path=require('path');const root=process.argv[1],id=process.argv[2];const p={job:path.join(root,'.jobs',id+'.json'),manifest:path.join(root,id.slice(4,8),id.slice(8,10),id,'manifest.json'),dump:path.join(root,id.slice(4,8),id.slice(8,10),id,'database.dump')};function regular(f){const s=fs.lstatSync(f);if(!s.isFile()||s.isSymbolicLink())throw Error('not-regular');return s}regular(p.job);regular(p.manifest);const j=JSON.parse(fs.readFileSync(p.job,'utf8')),m=JSON.parse(fs.readFileSync(p.manifest,'utf8')),s=regular(p.dump),h=crypto.createHash('sha256');const fd=fs.openSync(p.dump,'r');try{const b=Buffer.alloc(65536);let n;while((n=fs.readSync(fd,b,0,b.length,null))>0)h.update(b.subarray(0,n));}finally{fs.closeSync(fd)}const safe=x=>({id:x.id,status:x.status,complete:x.complete,sizeBytes:x.sizeBytes,integrity:x.integrity});process.stdout.write(JSON.stringify({job:safe(j),manifest:safe(m),actual:{bytes:s.size,sha256:h.digest('hex')}}));`;
const targetEvidenceScript = `const fs=require('fs'),crypto=require('crypto'),path=require('path');const root=process.argv[1],stage=process.argv[2],id=process.argv[3],expected={bytes:Number(process.argv[4]),sha256:process.argv[5]};const dir=id.slice(4,8)+'/'+id.slice(8,10)+'/'+id;const p={job:path.join(stage,'.jobs',id+'.json'),manifest:path.join(stage,dir,'manifest.json'),dump:path.join(stage,dir,'database.dump')};function regular(f){const s=fs.lstatSync(f);if(!s.isFile()||s.isSymbolicLink())throw Error('not-regular');return s}regular(p.job);regular(p.manifest);const j=JSON.parse(fs.readFileSync(p.job,'utf8')),m=JSON.parse(fs.readFileSync(p.manifest,'utf8')),s=regular(p.dump),h=crypto.createHash('sha256');const fd=fs.openSync(p.dump,'r');try{const b=Buffer.alloc(65536);let n;while((n=fs.readSync(fd,b,0,b.length,null))>0)h.update(b.subarray(0,n));}finally{fs.closeSync(fd)}const actual={bytes:s.size,sha256:h.digest('hex')};if(j.id!==id||j.status!=='COMPLETED'||j.complete!==true||j.sizeBytes!==expected.bytes||j.integrity?.checksum?.value!==expected.sha256||j.integrity?.checksum?.bytes!==expected.bytes||m.id!==id||m.status!=='COMPLETED'||m.complete!==true||m.sizeBytes!==expected.bytes||m.integrity?.checksum?.value!==expected.sha256||m.integrity?.checksum?.bytes!==expected.bytes||actual.bytes!==expected.bytes||actual.sha256!==expected.sha256)throw Error('integrity-mismatch');for(const x of [path.join(root,dir),path.join(root,'.jobs',id+'.json')])if(fs.existsSync(x))throw Error('target-collision');process.stdout.write(JSON.stringify({id,bytes:actual.bytes,sha256:actual.sha256,job:'completed',manifest:'consistent'}));`;
const commitScript = `const fs=require('fs'),path=require('path');const root=process.argv[1],stage=process.argv[2],id=process.argv[3],dir=id.slice(4,8)+'/'+id.slice(8,10)+'/'+id,finalDir=path.join(root,dir),jobs=path.join(root,'.jobs'),job=path.join(jobs,id+'.json');if(fs.existsSync(finalDir)||fs.existsSync(job))throw Error('target-collision');fs.mkdirSync(path.dirname(finalDir),{recursive:true});fs.mkdirSync(finalDir);for(const [src,dst] of [[path.join(stage,dir,'database.dump'),path.join(finalDir,'database.dump')],[path.join(stage,dir,'manifest.json'),path.join(finalDir,'manifest.json')],[path.join(stage,'.jobs',id+'.json'),job]]){fs.linkSync(src,dst);fs.unlinkSync(src)}fs.rmSync(stage,{recursive:true});process.stdout.write('committed');`;

function execIn(container, args) { return docker(['exec', container, ...args]); }
async function remoteEvidence(container, root, id) {
  const out = execIn(container, ['node', '-e', sourceReadScript, root, id]);
  return JSON.parse(out);
}
function runTarStream(source, target, sourceRoot, stageRoot, paths) {
  return new Promise((resolve, reject) => {
    const src = spawn('docker.exe', ['--context', HANDOFF.context, 'exec', source, 'tar', '-C', sourceRoot, '-cf', '-', paths.relativeDump, paths.relativeManifest, paths.relativeJob], { stdio: ['ignore', 'pipe', 'pipe'] });
    const dst = spawn('docker.exe', ['--context', HANDOFF.context, 'exec', '-i', target, 'tar', '-C', stageRoot, '-xf', '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let failed = false; let srcErr = ''; let dstErr = '';
    src.stderr.on('data', (b) => { srcErr += b.toString(); }); dst.stderr.on('data', (b) => { dstErr += b.toString(); });
    src.on('error', (e) => { failed = true; dst.stdin.destroy(); reject(e); }); dst.on('error', (e) => { failed = true; src.stdout.destroy(); reject(e); });
    src.stdout.pipe(dst.stdin);
    let closed = 0;
    const finish = () => { if (++closed !== 2 || failed) return; if (src.exitCode !== 0 || dst.exitCode !== 0) reject(new Error(`Artifact stream failed (source=${src.exitCode}, target=${dst.exitCode}); ${srcErr.slice(0,160)} ${dstErr.slice(0,160)}`)); else resolve(); };
    src.on('close', finish); dst.on('close', finish);
  });
}

export async function preflight() {
  const source = inspect(HANDOFF.sourceContainer), target = inspect(HANDOFF.targetContainer);
  const restore = inspect('bikubuy_backup_verify_restore_pg');
  const sourcePg = inspect('bikubuy_backup_verify_source_pg');
  const protectedPg = inspect('ecommerce_postgres');
  if (source.State?.Running !== true || target.State?.Running !== true) throw new Error('Source or verification API container is not running.');
  const plan = validateMountPlan(source, target, restore, sourcePg, protectedPg);
  const paths = artifactPaths(plan.sourceRoot);
  if (!under(paths.dump, '/var/backups/bikubuy')) throw new Error('Source artifact path is outside the approved original backup mount.');
  const evidence = await remoteEvidence(HANDOFF.sourceContainer, plan.sourceRoot, HANDOFF.id);
  verifyRecordedArtifact(evidence.job, evidence.manifest, evidence.actual);
  const targetProbe = execIn(HANDOFF.targetContainer, ['node', '-e', `const fs=require('fs'),p=require('path'),r=process.argv[1],id=process.argv[2],d=id.slice(4,8)+'/'+id.slice(8,10)+'/'+id,dir=x=>{try{return fs.lstatSync(x).isDirectory()&&!fs.lstatSync(x).isSymbolicLink()}catch{return false}},w=x=>{try{fs.accessSync(x,fs.constants.W_OK);return true}catch{return false}};process.stdout.write(JSON.stringify({root:dir(r),jobs:dir(p.join(r,'.jobs')),writable: w(r)&&w(p.join(r,'.jobs')),dump:fs.existsSync(p.join(r,d,'database.dump')),manifest:fs.existsSync(p.join(r,d,'manifest.json')),job:fs.existsSync(p.join(r,'.jobs',id+'.json'))}))`, plan.targetRoot, HANDOFF.id]);
  const tp = JSON.parse(targetProbe);
  if (!tp.root || !tp.jobs || !tp.writable || tp.dump || tp.manifest || tp.job) throw new Error('Target storage is unavailable, not writable by the API user, or already contains an approved artifact path.');
  return { plan, paths, evidence: { id: HANDOFF.id, bytes: evidence.actual.bytes, sha256: evidence.actual.sha256 } };
}

export async function handoff({ preflightOnly = false } = {}) {
  const result = await preflight();
  if (preflightOnly) return { ...result.evidence, sourceArtifactPath: result.paths.dump, targetArtifactPath: artifactPaths(result.plan.targetRoot).dump, handoff: 'NOT_PERFORMED', targetVolumeSeparate: true, targetReadWrite: true, sourceVolumeWritten: false };
  const stageRoot = pathPosix.join(result.plan.targetRoot, `.handoff-${HANDOFF.id}-${process.pid}`);
  execIn(HANDOFF.targetContainer, ['node', '-e', `const fs=require('fs');fs.mkdirSync(process.argv[1],{recursive:false,mode:0o700})`, stageRoot]);
  try {
    await runTarStream(HANDOFF.sourceContainer, HANDOFF.targetContainer, result.plan.sourceRoot, stageRoot, result.paths);
    const verified = JSON.parse(execIn(HANDOFF.targetContainer, ['node', '-e', targetEvidenceScript, result.plan.targetRoot, stageRoot, HANDOFF.id, String(HANDOFF.bytes), HANDOFF.sha256]));
    execIn(HANDOFF.targetContainer, ['node', '-e', commitScript, result.plan.targetRoot, stageRoot, HANDOFF.id]);
    const final = JSON.parse(execIn(HANDOFF.targetContainer, ['node', '-e', sourceReadScript, result.plan.targetRoot, HANDOFF.id]));
    verifyRecordedArtifact(final.job, final.manifest, final.actual);
    return { ...verified, sourceArtifactPath: result.paths.dump, targetArtifactPath: artifactPaths(result.plan.targetRoot).dump, handoff: 'COMPLETE', targetVolumeSeparate: true, targetReadWrite: true, sourceVolumeWritten: false };
  } catch (e) {
    // Preserve the uniquely named staging directory as evidence; the source and final paths remain untouched.
    throw new Error(`Handoff did not complete; the original artifact is unchanged. Staging status must be inspected at the verification volume. ${e.message}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  handoff({ preflightOnly: process.argv.includes('--preflight-only') })
    .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
    .catch((e) => { process.stderr.write(`Handoff stopped safely: ${e.message}\n`); process.exitCode = 1; });
}
