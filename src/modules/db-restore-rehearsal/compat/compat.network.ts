/**
 * 09DBD network boundary. Linux only, fail closed.
 *
 * A dedicated transient UID is assigned to the compatibility process. A narrowly-scoped nftables
 * output chain allows TCP only to the exact numeric PostgreSQL address/port and the one loopback
 * port used by the in-process API checks; every other packet from that UID is dropped. The child
 * must use a numeric PostgreSQL host so it never needs DNS egress. The boundary is installed and
 * read back before the application child is spawned.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { isIP } from 'node:net';
import { createServer } from 'node:net';

export class CompatNetworkIsolationError extends Error {
  readonly code = 'NETWORK_ISOLATION_UNAVAILABLE';
  constructor() { super('The operating system could not enforce the compatibility network boundary.'); this.name = 'CompatNetworkIsolationError'; }
}

export interface NetworkBoundary {
  uid: number;
  table: string;
  evidence: string;
  command: string;
  args: string[];
  cleanup(): Promise<boolean>;
}

export interface NetworkEndpoint { host: string; port: string; apiPort: number }

export async function reserveLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
  if (!address || typeof address === 'string') throw new CompatNetworkIsolationError();
  return address.port;
}

const run = (file: string, args: string[], input?: string) => spawnSync(file, args, {
  shell: false, windowsHide: true, encoding: 'utf8', input, timeout: 10_000,
  env: { PATH: process.env.PATH ?? '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C' },
});

function validateEndpoint(e: NetworkEndpoint): 4 | 6 {
  const family = isIP(e.host);
  if (family !== 4 && family !== 6) throw new CompatNetworkIsolationError();
  if (!/^\d{1,5}$/.test(e.port) || Number(e.port) < 1 || Number(e.port) > 65535 || !Number.isInteger(e.apiPort) || e.apiPort < 1024 || e.apiPort > 65535) throw new CompatNetworkIsolationError();
  return family;
}

async function uidInUse(uid: number): Promise<boolean> {
  try {
    for (const name of await fs.readdir('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const status = await fs.readFile(`/proc/${name}/status`, 'utf8').catch(() => '');
      if (new RegExp(`^Uid:\\s+${uid}(?:\\s|$)`, 'm').test(status)) return true;
    }
  } catch { return true; }
  return false;
}

async function unusedUid(): Promise<number> {
  for (let i = 0; i < 80; i++) {
    const uid = randomInt(40_000, 60_000);
    const passwd = run('getent', ['passwd', String(uid)]);
    if (passwd.error || passwd.status !== 0 || !passwd.stdout.trim()) {
      if (!(await uidInUse(uid))) return uid;
    }
  }
  throw new CompatNetworkIsolationError();
}

/** Creates an OS firewall policy for an otherwise empty, temporary UID. */
export async function createCompatNetworkBoundary(endpoint: NetworkEndpoint): Promise<NetworkBoundary> {
  const family = validateEndpoint(endpoint);
  if (process.platform !== 'linux' || typeof process.getuid !== 'function' || process.getuid() !== 0) throw new CompatNetworkIsolationError();
  const nft = run('nft', ['--version']);
  const setpriv = run('setpriv', ['--version']);
  const setprivHelp = run('setpriv', ['--help']);
  if (nft.error || nft.status !== 0 || setpriv.error || setpriv.status !== 0 || setprivHelp.error || setprivHelp.status !== 0 || !setprivHelp.stdout.includes('--pdeathsig')) throw new CompatNetworkIsolationError();

  const uid = await unusedUid();
  const table = `bk09dbd_${randomBytes(8).toString('hex')}`;
  const dbRule = family === 6
    ? `meta skuid ${uid} ip6 daddr ${endpoint.host} tcp dport ${endpoint.port} accept`
    : `meta skuid ${uid} ip daddr ${endpoint.host} tcp dport ${endpoint.port} accept`;
  const script = `table inet ${table} {\n chain output {\n  type filter hook output priority -300; policy accept;\n  meta skuid ${uid} oifname "lo" tcp dport ${endpoint.apiPort} accept\n  ${dbRule}\n  meta skuid ${uid} counter drop\n }\n}\n`;
  const add = run('nft', ['-f', '-'], script);
  if (add.error || add.status !== 0) throw new CompatNetworkIsolationError();
  const readback = run('nft', ['list', 'table', 'inet', table]);
  if (readback.error || readback.status !== 0 || !readback.stdout.includes(dbRule) || !readback.stdout.includes(`meta skuid ${uid} counter drop`) || !readback.stdout.includes(`tcp dport ${endpoint.apiPort} accept`)) {
    run('nft', ['delete', 'table', 'inet', table]);
    throw new CompatNetworkIsolationError();
  }
  const dropPackets = (s: string): number | null => {
    const m = new RegExp(`meta skuid ${uid} counter packets (\\d+) bytes \\d+ drop`).exec(s);
    return m ? Number(m[1]) : null;
  };
  const beforeProbe = dropPackets(readback.stdout);
  const probe = run('setpriv', [`--reuid=${uid}`, `--regid=${process.getgid?.() ?? 0}`, '--clear-groups', '--no-new-privs', '--bounding-set=-all', '--pdeathsig=TERM', '--', process.execPath, '-e', "const net=require('node:net'); const s=net.connect(9,'127.0.0.1'); s.setTimeout(1200); s.on('timeout',()=>process.exit(2)); s.on('connect',()=>process.exit(3)); s.on('error',()=>process.exit(0));"]);
  const afterProbe = run('nft', ['list', 'table', 'inet', table]);
  const afterProbeDrops = afterProbe.status === 0 ? dropPackets(afterProbe.stdout) : null;
  if (probe.error || probe.status !== 2 || beforeProbe === null || afterProbeDrops === null || afterProbeDrops <= beforeProbe) {
    run('nft', ['delete', 'table', 'inet', table]);
    throw new CompatNetworkIsolationError();
  }

  return {
    uid, table,
    evidence: `Linux nftables rules read back for temporary UID ${uid}; a denied loopback TCP probe incremented the drop counter. Only the exact harness-issued PostgreSQL endpoint and loopback API port ${endpoint.apiPort} are allowed; all other egress is dropped.`,
    command: 'setpriv',
    args: [`--reuid=${uid}`, `--regid=${process.getgid?.() ?? 0}`, '--clear-groups', '--no-new-privs', '--bounding-set=-all', '--pdeathsig=TERM', '--'],
    cleanup: async () => {
      const r = run('nft', ['delete', 'table', 'inet', table]);
      if (r.error || r.status !== 0) return false;
      const verify = run('nft', ['list', 'tables']);
      return !verify.error && verify.status === 0 && !verify.stdout.split(/\r?\n/).some((line) => line.trim() === `table inet ${table}`);
    },
  };
}

export function compatIsolationPrerequisiteReason(): string | null {
  if (process.platform !== 'linux') return 'OS network isolation is supported only on Linux hosts with the required firewall capabilities.';
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return 'OS network isolation requires a privileged Linux service with nftables and setpriv access.';
  const help = run('setpriv', ['--help']);
  if (run('nft', ['--version']).status !== 0 || run('setpriv', ['--version']).status !== 0 || help.status !== 0 || !help.stdout.includes('--pdeathsig')) return 'The Linux nftables or required setpriv parent-death-signal support is unavailable.';
  return null;
}
